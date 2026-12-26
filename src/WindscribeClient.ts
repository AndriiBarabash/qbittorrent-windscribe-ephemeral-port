import AsyncLock from 'async-lock';
import {default as axios} from 'axios';
import Keyv, {type KeyvStoreAdapter} from 'keyv';
import qs from 'qs';
import crypto from 'crypto';
import * as OTPAuth from 'otpauth';
import {solveCaptcha} from './CaptchaSolver.js';


const lock = new AsyncLock();

const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/104.0.0.0 Safari/537.36';

// Base URL for Windscribe's JSON API, used for authentication and port forwarding.
const API_BASE_URL = 'https://api.windscribe.com';

// Static client secret used to sign the login requests, extracted from the
// Windscribe clients. Each login request must carry `time` (unix seconds) and
// `client_auth_hash = md5(CLIENT_AUTH_SECRET + time)`.
const CLIENT_AUTH_SECRET = '952b4412f002315aa50751032fcaab03';

// Windscribe issues ~24h sessions; used for local cache expiry only.
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Build the `time` + `client_auth_hash` query string required to sign an API request.
function buildClientAuthQuery(): string {
  const time = Math.floor(Date.now() / 1000);
  const clientAuthHash = crypto.createHash('md5').update(CLIENT_AUTH_SECRET + time).digest('hex');
  return `time=${time}&client_auth_hash=${clientAuthHash}`;
}

// Error code returned by the API when the session is missing, invalid or expired.
const ERROR_SESSION_INVALID = 701;

// Ephemeral ports live for 7 days.
const EPF_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

export interface PortForwardingInfo {
  id: string; // needed to delete the port
  startTs: number; // creation time in unix seconds
  ports: [external: number, internal: number];
}

interface ApiResponse {
  errorCode?: number;
  errorMessage?: string;
  errorDescription?: string;
  data?: unknown;
}

interface RawPortForward {
  id?: number | string;
  // names used by data.epf
  ext?: number | string;
  int?: number | string;
  // names used by the list variants
  external_port?: number | string;
  internal_port?: number | string;
  start_ts?: number | string;
}

export interface WindscribePort {
  port: number,
  expires: Date,
}

// Extract the active port from an API response. Accepts the same response shapes
// as the Windscribe website: a list of ports, or a single `epf` object.
function parsePortForwardingInfo(res: ApiResponse): PortForwardingInfo | null {
  const data = res.data as RawPortForward[] | {
    ports?: RawPortForward[];
    port_forwards?: RawPortForward[];
    epf?: RawPortForward;
  } | null | undefined;

  const list = [data, !Array.isArray(data) && data?.ports, !Array.isArray(data) && data?.port_forwards]
    .find((x): x is RawPortForward[] => Array.isArray(x));
  const raw = list ? list[0] : !Array.isArray(data) && data?.epf;
  if (!raw) {
    return null;
  }

  const external = Number(raw.ext ?? raw.external_port);
  const internal = Number(raw.int ?? raw.internal_port);
  const startTs = Number(raw.start_ts);
  if (!(external > 0) || !(internal > 0) || !(startTs > 0)) {
    throw new Error(`Unrecognized port data: ${JSON.stringify(raw)}`);
  }

  return {
    id: String(raw.id ?? external),
    startTs: startTs < 1e12 ? startTs : Math.floor(startTs / 1000), // tolerate milliseconds
    ports: [external, internal],
  };
}

export class WindscribeClient {

  private cache: Keyv<string>;
  private readonly totp: OTPAuth.TOTP | null = null;

  constructor(
    private username: string,
    private password: string,
    private flaresolverrUrl: string,
    cache?: KeyvStoreAdapter,
    totpSecret?: string,
  ) {
    this.cache = new Keyv({
      store: cache,
      namespace: 'windscribe',
    });

    if (totpSecret) {
      this.totp = new OTPAuth.TOTP({
        issuer: 'Windscribe',
        label: username,
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: totpSecret,
      });
      console.log('2FA TOTP configured for Windscribe login');
    }
  }

  async updatePort(): Promise<WindscribePort> {
    // check for current status, this will also log in if needed
    let portForwardingInfo = await this.getPortForwardingInfo();

    // check for mismatched ports if any present
    if (portForwardingInfo && portForwardingInfo.ports[0] != portForwardingInfo.ports[1]) {
      console.log('Detected mismatched ports, removing existing ports');
      await this.removeEphemeralPort(portForwardingInfo.id);

      // update data to match current state
      portForwardingInfo = null;
      await this.cache.delete('port');
    }

    // request new port if we don't have any
    if (!portForwardingInfo) {
      console.log('No windscribe port configured, requesting new matching ephemeral port');
      portForwardingInfo = await this.requestMatchingEphemeralPort();
    } else {
      console.log(`Using existing windscribe ephemeral port: ${portForwardingInfo.ports[0]}`);
    }

    const ret = {
      port: portForwardingInfo.ports[0],
      expires: new Date((portForwardingInfo.startTs + EPF_LIFETIME_SECONDS) * 1000),
    };

    await this.cache.set('port', ret.port.toString(), ret.expires.getTime() - Date.now());

    return ret;
  }

  async getPort(): Promise<WindscribePort | null> {
    const cachedPort = await this.cache.get('port', {raw: true});
    return cachedPort == undefined ? null : {
      port: parseInt(cachedPort.value),
      expires: new Date(cachedPort.expires),
    };
  }

  private async getSession(forceLogin: boolean = false): Promise<string> {
    return lock.acquire('getSession', async () => {
      if (forceLogin) {
        // force clear the session
        await this.cache.delete('sessionCookie');
      } else {
        // try to get cached value
        const cachedCookie = await this.cache.get('sessionCookie');
        if (cachedCookie != undefined) {
          return cachedCookie;
        }
      }

      // get a new session
      console.log(`Invalid/missing session cookie, logging into windscribe`);
      const sessionCookie = await this.login();
      await this.cache.set('sessionCookie', sessionCookie.value, sessionCookie.expires.getTime() - Date.now());
      console.log(`Successfully logged into windscribe, session expires in ${Math.floor((sessionCookie.expires.getTime() - Date.now()) / (100 * 60)) / 10} minutes`);

      return sessionCookie.value;
    });
  }

  private async login(): Promise<{value: string, expires: Date}> {
    try {
      // Headers shared by both API requests. The Windscribe API is a JSON API
      // on api.windscribe.com (Origin/Referer must point at windscribe.com).
      const apiHeaders = {
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Origin': 'https://windscribe.com',
        'Referer': 'https://windscribe.com/',
      };

      // Step 1: Obtain a single-use secure token (and its signature) from the API.
      interface CaptchaChallenge {
        background: string;
        slider?: string;
        top: number;
        type?: string;
      }

      interface AuthTokenResponse {
        errorCode?: number;
        errorMessage?: string;
        data?: {
          token?: string;
          token_sig?: string;
          captcha?: CaptchaChallenge;
        };
      }

      const authResponse = await axios.post<AuthTokenResponse>(
        `${API_BASE_URL}/AuthToken/login?${buildClientAuthQuery()}`,
        {username: this.username, password: this.password},
        {headers: apiHeaders, validateStatus: status => status >= 200 && status < 500}
      );

      if (authResponse.data.errorCode) {
        throw new Error(`Auth token error (${authResponse.data.errorCode}): ${authResponse.data.errorMessage}`);
      }

      const secureToken = authResponse.data.data?.token;
      const secureTokenSig = authResponse.data.data?.token_sig;
      if (!secureToken || !secureTokenSig) {
        throw new Error('No token/token_sig in auth response');
      }

      // Solve a CAPTCHA challenge if one was returned (rare; only under bot suspicion).
      let captchaSolution: { offset: number; trail: { x: number[]; y: number[] } } | null = null;
      if (authResponse.data.data?.captcha?.background) {
        console.log('CAPTCHA challenge received, attempting to solve...');
        const captchaData = authResponse.data.data.captcha;
        captchaSolution = await solveCaptcha({
          background: captchaData.background,
          slider: captchaData.slider,
          top: captchaData.top,
        });
        console.log(`CAPTCHA solved: offset=${captchaSolution.offset}`);
      }
      console.log('Successfully obtained auth token' + (captchaSolution ? ' (with CAPTCHA)' : ''));

      // Step 2: Exchange the secure token for a session. The token is single-use,
      // so the 2FA code (when configured) must be sent in this same request.
      const sessionData: Record<string, unknown> = {
        username: this.username,
        password: this.password,
        session_type_id: 1,
        platform: 'legacy-web',
        secure_token: secureToken,
        secure_token_sig: secureTokenSig,
      };

      if (this.totp) {
        sessionData['2fa_code'] = this.totp.generate();
        console.log('Generated 2FA TOTP code for login');
      }

      // Field names inferred from the previous flow; only sent if a CAPTCHA was actually presented.
      if (captchaSolution) {
        sessionData.captcha_solution = captchaSolution.offset;
        sessionData.captcha_trail = {
          x: captchaSolution.trail.x,
          y: captchaSolution.trail.y,
        };
      }

      interface SessionResponse {
        errorCode?: number;
        errorMessage?: string;
        errorDescription?: string;
        data?: {
          session_auth_hash?: string;
        };
      }

      const sessionRes = await axios.post<SessionResponse>(
        `${API_BASE_URL}/Session?${buildClientAuthQuery()}`,
        sessionData,
        {headers: apiHeaders, validateStatus: status => status >= 200 && status < 500}
      );

      if (sessionRes.data.errorCode) {
        // 1340 = "Please provide a 2FA code"
        if (sessionRes.data.errorCode === 1340) {
          throw new Error('Windscribe 2FA required. Set the WINDSCRIBE_TOTP_SECRET environment variable.');
        }
        throw new Error(`Session error (${sessionRes.data.errorCode}): ${sessionRes.data.errorMessage ?? sessionRes.data.errorDescription}`);
      }

      const sessionAuthHash = sessionRes.data.data?.session_auth_hash;
      if (!sessionAuthHash) {
        throw new Error('No session_auth_hash in session response');
      }

      // This value is the bearer token used for all further API requests.
      console.log('Successfully got login cookies');
      return {
        value: sessionAuthHash,
        expires: new Date(Date.now() + SESSION_TTL_MS),
      };
    } catch (error) {
      throw new Error(`Failed to log into windscribe: ${error.message}`);
    }
  }

  /**
   * Force a fresh login against the Windscribe API and return the resulting
   * session hash (the ws_session_auth_hash value).
   */
  async verifyLogin(): Promise<string> {
    return this.getSession(true);
  }

  /**
   * Call the ephemeral port forwarding API, the same one used by
   * https://windscribe.com/myaccount/port-forwarding. Logs in again (once) if the
   * session was rejected.
   */
  private async portForwardingRequest(
    method: 'GET' | 'POST' | 'DELETE',
    params: Record<string, string> = {},
    forceLogin: boolean = false,
  ): Promise<ApiResponse> {
    const session = await this.getSession(forceLogin);

    const res = await axios.request<ApiResponse>({
      url: `${API_BASE_URL}/EphPortForwarding`,
      method,
      headers: {
        'Authorization': `Bearer ${session}`,
        'User-Agent': userAgent,
        'Origin': 'https://windscribe.com',
        'Referer': 'https://windscribe.com/',
        ...(method != 'GET' && {'Content-Type': 'application/x-www-form-urlencoded'}),
      },
      data: method == 'GET' ? undefined : qs.stringify({session_auth_hash: session, ...params}),
      // API errors come with a 4xx status and details in the body
      validateStatus: status => status >= 200 && status < 500,
    });

    if (res.data?.errorCode === ERROR_SESSION_INVALID && !forceLogin) {
      // force to login again as the current session is invalid
      return this.portForwardingRequest(method, params, true);
    }

    if (res.data?.errorCode) {
      throw new Error(`API error (${res.data.errorCode}): ${res.data.errorMessage ?? res.data.errorDescription}`);
    }

    // anything else that isn't a successful JSON response (for example a Cloudflare page)
    if (res.status >= 300 || typeof res.data != 'object' || res.data === null) {
      throw new Error(`Unexpected API response (HTTP ${res.status})`);
    }

    return res.data;
  }

  /**
   * Get the active ephemeral port, or null if there is none.
   */
  async getPortForwardingInfo(): Promise<PortForwardingInfo | null> {
    try {
      return parsePortForwardingInfo(await this.portForwardingRequest('GET'));
    } catch (error) {
      throw new Error(`Failed to get port forwarding info: ${error.message}`);
    }
  }

  async removeEphemeralPort(id: string): Promise<void> {
    try {
      await this.portForwardingRequest('DELETE', {id});
      console.log('Deleted ephemeral port');
    } catch (error) {
      throw new Error(`Failed to delete ephemeral port: ${error.message}`);
    }
  }

  async requestMatchingEphemeralPort(): Promise<PortForwardingInfo> {
    try {
      // not sending a port requests a matching one
      await this.portForwardingRequest('POST');

      // read the new port back, just like the website does
      const res = await this.portForwardingRequest('GET');
      const info = parsePortForwardingInfo(res);
      if (!info) {
        throw new Error(`No port present after requesting one, got: ${JSON.stringify(res.data)}`);
      }

      console.log(`Created new matching ephemeral port: ${info.ports[0]}`);
      return info;
    } catch (error) {
      throw new Error(`Failed to request matching ephemeral port: ${error.message}`);
    }
  }

}
