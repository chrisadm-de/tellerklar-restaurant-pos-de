// TellerKlar updater — a tiny sidecar that moves the app's containers to a
// specific published version. Needed because a container can't replace itself,
// and because CasaOS pins every image to an exact version (no :latest), so
// "pull the same tag again" (Watchtower) would never find anything new.
//
//   POST /v1/update  {"version":"1.5.0"}   Authorization: Bearer <UPDATER_TOKEN>
//   GET  /v1/status                         same auth -> {state, version, error}
//
// Safety: it only ever touches the containers named in TARGET_CONTAINERS, and
// only swaps the *tag* of the image each one already runs (same repository),
// so it can't be pointed at an arbitrary image. Images are pulled first — if
// that fails nothing has been touched. Each container is replaced with the
// same config/network/volumes/devices; on any failure the old one is put back.
// Data lives in volumes/bind mounts, which are never removed.
const http = require('node:http');
const crypto = require('node:crypto');

const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
// Fail closed: this process holds the Docker socket, so an empty token must
// lock every endpoint rather than leave it open (authed() already denies when
// the token is empty). No default value — a published default would be a
// publicly known password.
const TOKEN = process.env.UPDATER_TOKEN || '';
const TARGETS = (process.env.TARGET_CONTAINERS || 'tellerklar-restaurant-backend,tellerklar-restaurant-web').split(',').map((s) => s.trim()).filter(Boolean);
const PORT = Number(process.env.PORT || 8080);
const VERSION_RE = /^\d+\.\d+\.\d+$/;
// 1.10.0 > 1.9.2. A tag that is not plain x.y.z (a "latest", a branch name) is never treated as older or newer.
function olderThan(a, b) {
  if (!VERSION_RE.test(a) || !VERSION_RE.test(b)) return false;
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

// A container running a non-semver tag (:dev from a local `up --build`, :edge
// from CasaOS, :latest) has no comparable version. Moving it to a release is a
// one-way conversion nobody asked for and, for :dev, silently replaces a local
// build. Require the operator to opt in explicitly instead of guessing.
const isPinned = (tag) => VERSION_RE.test(String(tag));

const status = { state: 'idle', version: null, error: null, step: null };

function docker(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ socketPath: SOCKET, method, path, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) {
          let msg = text;
          try { msg = JSON.parse(text).message || text; } catch {}
          return reject(new Error(`docker ${method} ${path.split('?')[0]} -> ${res.statusCode}: ${msg}`));
        }
        resolve(text);
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const json = async (m, p, b) => { const t = await docker(m, p, b); return t ? JSON.parse(t) : null; };
const enc = encodeURIComponent;

function splitImage(ref) {
  // "ghcr.io/chrisadm-de/tellerklar-backend:1.4.0" -> repo + tag (a registry port
  // colon is before the last slash, so only a colon after it is a tag).
  const slash = ref.lastIndexOf('/');
  const colon = ref.indexOf(':', slash + 1);
  return colon === -1 ? { repo: ref, tag: 'latest' } : { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) };
}

async function pull(repo, tag) {
  const out = await docker('POST', `/images/create?fromImage=${enc(repo)}&tag=${enc(tag)}`);
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.error) throw new Error(`pull ${repo}:${tag} failed: ${o.error}`);
  }
}

function createBody(info, image, imageEnv = []) {
  const cfg = { ...info.Config, Image: image };
  // The old container's Env also holds everything its *image* baked in (e.g.
  // APP_VERSION). Carrying those over would pin the new container to the old
  // image's values, so keep only what was set on the container itself
  // (compose / CasaOS environment).
  if (Array.isArray(cfg.Env) && imageEnv.length > 0) {
    const baked = new Set(imageEnv);
    cfg.Env = cfg.Env.filter((e) => !baked.has(e));
  }
  // An unset hostname defaults to the old container's id — don't carry that over.
  if (cfg.Hostname && info.Id.startsWith(cfg.Hostname)) delete cfg.Hostname;
  const endpoints = {};
  for (const [name, n] of Object.entries(info.NetworkSettings.Networks || {})) {
    endpoints[name] = { Aliases: (n.Aliases || []).filter((a) => !info.Id.startsWith(a)), Links: n.Links || null };
  }
  return { ...cfg, HostConfig: info.HostConfig, NetworkingConfig: { EndpointsConfig: endpoints } };
}

async function replace(name, newImage) {
  const info = await json('GET', `/containers/${enc(name)}/json`);
  const oldName = `${name}-old`;
  const wasRunning = !!info.State?.Running;
  await docker('DELETE', `/containers/${enc(oldName)}?force=true`).catch(() => {}); // leftover from a failed run
  let stopped = false;
  let renamed = false;
  try {
    // stop/rename used to sit outside the try: a rename failure left the app
    // stopped with no rollback at all.
    await docker('POST', `/containers/${enc(name)}/stop?t=20`);
    stopped = true;
    await docker('POST', `/containers/${enc(name)}/rename?name=${enc(oldName)}`);
    renamed = true;
    const oldImage = await json('GET', `/images/${enc(info.Image)}/json`).catch(() => null);
    const created = await json(
      'POST',
      `/containers/create?name=${enc(name)}`,
      createBody(info, newImage, oldImage?.Config?.Env ?? []),
    );
    await docker('POST', `/containers/${enc(created.Id)}/start`);
  } catch (err) {
    await docker('DELETE', `/containers/${enc(name)}?force=true`).catch(() => {});
    if (renamed) {
      await docker('POST', `/containers/${enc(oldName)}/rename?name=${enc(name)}`).catch(() => {});
      if (wasRunning) await docker('POST', `/containers/${enc(name)}/start`).catch(() => {});
    } else if (stopped && wasRunning) {
      // Nothing was renamed, so the original container is still under `name`.
      await docker('POST', `/containers/${enc(name)}/start`).catch(() => {});
    }
    throw err;
  }
  await docker('DELETE', `/containers/${enc(oldName)}`).catch(() => {});
}

/** Put one already-replaced container back on its previous image. */
async function rollback(name, oldImage) {
  const info = await json('GET', `/containers/${enc(name)}/json`);
  const oldName = `${name}-old`;
  await docker('DELETE', `/containers/${enc(oldName)}?force=true`).catch(() => {});
  await docker('POST', `/containers/${enc(name)}/stop?t=20`).catch(() => {});
  await docker('POST', `/containers/${enc(name)}/rename?name=${enc(oldName)}`);
  try {
    // No baked-in env to strip here: the container's Env is compose's, and the
    // old image supplies its own APP_VERSION when it starts.
    const created = await json(
      'POST',
      `/containers/create?name=${enc(name)}`,
      createBody(info, oldImage, []),
    );
    await docker('POST', `/containers/${enc(created.Id)}/start`);
    await docker('DELETE', `/containers/${enc(oldName)}`).catch(() => {});
  } catch (err) {
    await docker('POST', `/containers/${enc(oldName)}/rename?name=${enc(name)}`).catch(() => {});
    if (info.State?.Running) await docker('POST', `/containers/${enc(name)}/start`).catch(() => {});
    throw err;
  }
}

async function run(version) {
  Object.assign(status, { state: 'pulling', version, error: null, step: 'pulling images' });
  try {
    const plan = [];
    for (const name of TARGETS) {
      const info = await json('GET', `/containers/${enc(name)}/json`);
      const { repo, tag } = splitImage(info.Config.Image);
      plan.push({ name, repo, from: tag, to: version });
    }
    // The token is the only thing standing between the network and a root process with the Docker socket, so an
    // update may not install an OLDER release (one with known holes) unless the operator opts in.
    if (process.env.UPDATER_ALLOW_DOWNGRADE !== 'true') {
      const down = plan.find((p) => olderThan(p.to, p.from));
      if (down) throw new Error(`Refusing to move ${down.name} from ${down.from} back to ${down.to}. Set UPDATER_ALLOW_DOWNGRADE=true to allow a rollback.`);
    }
    // An unpinned current tag (:dev from a local build, :edge from CasaOS,
    // :latest) cannot be compared, so the downgrade guard above silently
    // returns false for it and the first update would rewrite a local build to
    // a public release. Refuse unless the operator explicitly allows it.
    if (process.env.UPDATER_ALLOW_UNPINNED !== 'true') {
      const unpinned = plan.find((p) => !isPinned(p.from));
      if (unpinned) throw new Error(`Refusing to convert ${unpinned.name} from unpinned tag '${unpinned.from}' to ${unpinned.to}; set UPDATER_ALLOW_UNPINNED=true to allow it.`);
    }
    // Pull every image BEFORE touching a container. A missing web image must
    // not leave backend on the new version while web stays on the old one.
    for (const p of plan) await pull(p.repo, p.to);
    // Nothing to replace when every container is already on the target tag —
    // report that honestly instead of a green "done" after a no-op.
    if (plan.every((p) => p.from === p.to)) {
      Object.assign(status, { state: 'done', step: null });
      return;
    }
    status.state = 'restarting';
    const done = [];
    try {
      for (const p of plan) {
        if (p.from === p.to) continue;
        status.step = `restarting ${p.name}`;
        await replace(p.name, `${p.repo}:${p.to}`);
        done.push(p);
      }
    } catch (err) {
      // Roll back everything already swapped, not just the failing container.
      for (const p of done.reverse()) {
        try {
          status.step = `rolling back ${p.name}`;
          await rollback(p.name, `${p.repo}:${p.from}`);
        } catch (rbErr) {
          console.error(`rollback of ${p.name} failed:`, rbErr.message);
        }
      }
      throw err;
    }
    Object.assign(status, { state: 'done', step: null });
    // Best-effort cleanup of the superseded images so disks don't fill up.
    for (const p of done) await docker('DELETE', `/images/${enc(`${p.repo}:${p.from}`)}`).catch(() => {});
  } catch (err) {
    console.error('update failed:', err.message);
    Object.assign(status, { state: 'error', error: err.message, step: null });
  }
}

function authed(req) {
  const given = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
  const want = Buffer.from(TOKEN);
  return want.length > 0 && given.length === want.length && crypto.timingSafeEqual(given, want);
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (!authed(req)) return send(401, { error: 'unauthorized' });
  if (req.method === 'GET' && req.url === '/v1/status') return send(200, status);
  if (req.method === 'POST' && req.url === '/v1/update') {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 4096) req.destroy(); });
    req.on('end', () => {
      let version; try { version = JSON.parse(raw).version; } catch {}
      if (!VERSION_RE.test(String(version))) return send(400, { error: 'version must look like 1.2.3' });
      if (status.state === 'pulling' || status.state === 'restarting') return send(409, { error: 'update already running' });
      // Claim the state synchronously: run() is fire-and-forget and only sets
      // 'pulling' inside its async body, so two POSTs in the same tick would
      // both pass the check above and start competing replace loops.
      status.state = 'pulling';
      status.version = version;
      status.error = null;
      status.step = 'preparing';
      run(version); // runs on after this response; the app restarts underneath it
      send(202, { status: 'started', version });
    });
    return;
  }
  send(404, { error: 'not found' });
});

if (require.main === module) server.listen(PORT, () => console.log(`updater listening on :${PORT}, managing ${TARGETS.join(', ')}`));
module.exports = { splitImage, createBody, olderThan, isPinned };
