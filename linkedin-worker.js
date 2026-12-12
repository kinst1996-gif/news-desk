/* LinkedIn sign-in and posting for News Desk, run as a free Cloudflare Worker.
 *
 * The Client Secret lives only in the Worker's settings, never in this file or in the app.
 * Worker settings (Settings -> Variables and Secrets):
 *   LINKEDIN_CLIENT_ID       text
 *   LINKEDIN_CLIENT_SECRET   secret
 *   APP_URL                  optional, only if the dashboard moves
 *   OWNER_ID                 text, your LinkedIn member ID. Nobody else can connect or post.
 *                            To find it: leave it out, tap Connect in the app, and read it in the message.
 *   GH_TOKEN                 secret, for the news timer: a fine-grained GitHub token for the
 *                            news-desk repository only, with Actions: Read and write
 * Timer: Settings -> Trigger events -> Cron trigger, every 15 minutes
 * LinkedIn developer app -> Auth -> redirect URL:  https://<your-worker>.workers.dev/callback
 *
 * Nothing is stored here: the LinkedIn token is encrypted and kept by your own browser.
 */
const APP_URL = 'https://kinst1996-gif.github.io/news-desk/';
const API_VERSION = '202611';   // LinkedIn supports each version for at least a year
const SCOPES = 'openid profile w_member_social';
const REPO = 'kinst1996-gif/news-desk';

const enc = new TextEncoder();
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const now = () => Math.floor(Date.now() / 1000);

async function key(env) {
  const hash = await crypto.subtle.digest('SHA-256', enc.encode('newsdesk:' + env.LINKEDIN_CLIENT_SECRET));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function seal(env, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), enc.encode(JSON.stringify(data))));
  return b64(iv) + '.' + b64(box);
}
async function open(env, sealed, kind) {
  try {
    const [iv, box] = String(sealed).split('.');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await key(env), unb64(box));
    const data = JSON.parse(new TextDecoder().decode(plain));
    return data.kind === kind && data.exp > now() ? data : null;
  } catch (e) { return null; }
}

/* LinkedIn cuts a post short at characters such as ( ) [ ] unless they are escaped. Hashtags stay as they are. */
export const escapeText = (text) => text.split(/(#[\p{L}\p{N}]+)/u)
  .map((part, i) => (i % 2 ? part : part.replace(/[\\|{}@\[\]()<>#*_~]/g, '\\$&'))).join('');

/* Closed by default: with no OWNER_ID set, no account is accepted. */
const isOwner = (env, sub) => !!env.OWNER_ID && sub === String(env.OWNER_ID).trim();
const notOwner = (env, sub) => env.OWNER_ID
  ? 'This News Desk accepts only its owner’s LinkedIn account.'
  : `One more step: in Cloudflare add the variable OWNER_ID with the value ${sub} (your LinkedIn member ID), then connect again.`;

const page = (message, status = 400) => new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
const back = (app, params) => new Response(null, { status: 302, headers: { Location: app + '#' + new URLSearchParams(params), 'Referrer-Policy': 'no-referrer' } });

async function publish(env, request, session) {
  const form = await request.formData();
  const text = String(form.get('text') || '').trim();
  const image = form.get('image');
  if (!text) return { status: 400, body: { error: 'The post is empty.' } };
  if (text.length > 3000) return { status: 400, body: { error: 'The post is over 3000 characters.' } };

  const auth = { Authorization: 'Bearer ' + session.token, 'Linkedin-Version': API_VERSION, 'X-Restli-Protocol-Version': '2.0.0' };
  const owner = 'urn:li:person:' + session.sub;
  const payload = {
    author: owner, commentary: escapeText(text), visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
  };

  // If the picture fails, stop: nothing is published without it.
  if (image && typeof image !== 'string') {
    if (!/^image\/(jpeg|png|gif)$/.test(image.type) || image.size > 8e6) return { status: 400, body: { error: 'The picture must be a JPG, PNG or GIF under 8 MB.' } };
    const start = await fetch('https://api.linkedin.com/rest/images?action=initializeUpload', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ initializeUploadRequest: { owner } }),
    });
    if (!start.ok) return failed(start, 'LinkedIn refused the picture');
    const { value } = await start.json();
    const up = await fetch(value.uploadUrl, { method: 'PUT', headers: { Authorization: auth.Authorization }, body: await image.arrayBuffer() });
    if (!up.ok) return failed(up, 'The picture upload failed');
    payload.content = { media: { id: value.image, altText: 'Article image' } };
  }

  const res = await fetch('https://api.linkedin.com/rest/posts', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (res.status !== 201) return failed(res, 'LinkedIn refused the post');
  return { status: 200, body: { id: res.headers.get('x-restli-id') || '' } };
}

async function failed(res, what) {
  const detail = (await res.text()).slice(0, 300);
  return { status: res.status === 401 ? 401 : 502, body: { error: `${what} (${res.status}). ${detail}` } };
}

/* Timer: GitHub's own schedule skips many runs, so start the workflows from here. */
async function startWorkflow(env, file) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${file}/dispatches`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'news-desk-timer', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (!res.ok) {
    const err = new Error(`GitHub did not start ${file} (${res.status}): ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  console.log('started ' + file);
}

/* What a GitHub refusal usually means, in plain words (shown in the app). */
const hint = (status) => status === 401 ? 'The GitHub token is wrong or has expired. Make a new one and replace GH_TOKEN.'
  : status === 403 || status === 404 ? 'The GitHub token cannot start workflows. It must be for the news-desk repository only, with Actions set to Read and write.'
  : status === 422 ? 'GitHub says the workflow cannot be started this way.'
  : 'GitHub did not accept the request.';

export default {
  // Runs every 15 minutes: trends each time, news once an hour (at quarter past).
  async scheduled(event, env) {
    if (!env.GH_TOKEN) throw new Error('Add the GH_TOKEN secret in the Worker settings.');
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    const files = minute >= 15 && minute < 30 ? ['trends.yml', 'news.yml'] : ['trends.yml'];
    const results = await Promise.allSettled(files.map(f => startWorkflow(env, f)));
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length) throw new Error(failed.map(r => r.reason.message).join(' | '));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const app = env.APP_URL || APP_URL;
    const origin = new URL(app).origin;
    const redirect = url.origin + '/callback';
    if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) return page('Add LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in the Worker settings.', 500);

    if (url.pathname === '/login' && request.method === 'GET') {
      const nonce = url.searchParams.get('n') || '';
      if (!/^[A-Za-z0-9-]{16,64}$/.test(nonce)) return page('Start from the Connect button in News Desk.');
      const state = await seal(env, { kind: 'state', nonce, exp: now() + 600 });
      return Response.redirect('https://www.linkedin.com/oauth/v2/authorization?' + new URLSearchParams({
        response_type: 'code', client_id: env.LINKEDIN_CLIENT_ID, redirect_uri: redirect, state, scope: SCOPES,
      }), 302);
    }

    if (url.pathname === '/callback' && request.method === 'GET') {
      const state = await open(env, url.searchParams.get('state'), 'state');
      if (!state) return page('This sign-in expired. Go back to News Desk and tap Connect again.');
      if (url.searchParams.get('error')) return back(app, { li_error: url.searchParams.get('error_description') || url.searchParams.get('error'), n: state.nonce });
      const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirect,
          client_id: env.LINKEDIN_CLIENT_ID, client_secret: env.LINKEDIN_CLIENT_SECRET,
        }),
      });
      if (!tokenRes.ok) return back(app, { li_error: `LinkedIn did not accept the Client ID or Secret (${tokenRes.status}).`, n: state.nonce });
      const token = await tokenRes.json();
      const meRes = await fetch('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } });
      if (!meRes.ok) return back(app, { li_error: `Could not read your profile (${meRes.status}). Add "Sign In with LinkedIn using OpenID Connect" to your app.`, n: state.nonce });
      const me = await meRes.json();
      if (!isOwner(env, me.sub)) return back(app, { li_error: notOwner(env, me.sub), n: state.nonce });
      const exp = now() + (token.expires_in || 5184000);
      const session = await seal(env, { kind: 'session', token: token.access_token, sub: me.sub, exp });
      return back(app, { li: session, name: me.name || 'LinkedIn member', exp: String(exp), n: state.nonce });
    }

    if (url.pathname === '/post') {
      const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Allow-Methods': 'POST', Vary: 'Origin' };
      if (request.headers.get('Origin') !== origin) return page('Not allowed.', 403);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return page('Not allowed.', 405);
      const session = await open(env, (request.headers.get('Authorization') || '').replace(/^Bearer /, ''), 'session');
      let out = { status: 401, body: { error: 'Your LinkedIn sign-in expired. Connect again.' } };
      if (session && !isOwner(env, session.sub)) out = { status: 401, body: { error: notOwner(env, session.sub) } };
      else if (session) {
        try { out = await publish(env, request, session); }
        catch (e) { out = { status: 502, body: { error: 'Could not reach LinkedIn. Check your profile before trying again.' } }; }
      }
      return Response.json(out.body, { status: out.status, headers: cors });
    }

    // "Refresh now" button in the app: the owner starts the news and trends updates by hand.
    if (url.pathname === '/refresh') {
      const cors = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Allow-Methods': 'POST', Vary: 'Origin' };
      if (request.headers.get('Origin') !== origin) return page('Not allowed.', 403);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return page('Not allowed.', 405);
      const session = await open(env, (request.headers.get('Authorization') || '').replace(/^Bearer /, ''), 'session');
      if (!session || !isOwner(env, session.sub)) return Response.json({ error: 'Connect LinkedIn first (it signs you in as the owner).' }, { status: 401, headers: cors });
      if (!env.GH_TOKEN) return Response.json({ error: 'The GH_TOKEN secret is not set in the Worker.' }, { status: 500, headers: cors });
      const files = ['trends.yml', 'news.yml'];
      const results = await Promise.allSettled(files.map(f => startWorkflow(env, f)));
      const bad = results.find(r => r.status === 'rejected');
      if (bad) return Response.json({ error: hint(bad.reason.status) + ' (GitHub said ' + (bad.reason.status || 'no answer') + ')' }, { status: 502, headers: cors });
      return Response.json({ started: files }, { headers: cors });
    }

    return page('News Desk LinkedIn service is running. Timer token: ' + (env.GH_TOKEN ? 'added.' : 'not added yet.'), 200);
  },
};
