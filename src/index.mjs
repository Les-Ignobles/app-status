// Vérifie l'état App Store de toutes les apps du compte et poste sur Discord
// quand l'une d'elles change de statut (avec le tableau de toutes les apps).
//
// Variables (secrets GitHub) : ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY,
// DISCORD_WEBHOOK_URL. Optionnel (variable GitHub) : IGNORED_APPS, apps à ne
// jamais suivre, séparées par des virgules : bundle id, ou début du nom de
// l'app (sans tenir compte des majuscules). Ex. « Chat AI, Tourny ».
// Apps externes avec un `account` dans apps.json : clé App Store Connect de leur
// compte, dans <ACCOUNT>_ASC_ISSUER_ID, <ACCOUNT>_ASC_KEY_ID et
// <ACCOUNT>_ASC_PRIVATE_KEY.
// État précédent : state.json (commité par le workflow).

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { getWithRetry } from './http.mjs';
import { seal, sealKey, unseal } from './seal.mjs';
import {
  alignAccess,
  buildBoardMessage,
  buildChangeMessage,
  diff,
  hasDetails,
  keepNewestExternal,
  summarize,
  withoutAccess,
} from './status.mjs';

const STATE_FILE = new URL('../state.json', import.meta.url);
// Noms courts, groupes, apps externes et exclusions (cf. apps.json).
const config = JSON.parse(readFileSync(new URL('../apps.json', import.meta.url), 'utf8'));
const shortNames = new Map((config.internal ?? []).map((a) => [String(a.id), a.name]));
const { ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY, DISCORD_WEBHOOK_URL } = process.env;
const ignored = [(config.ignored ?? []).join(','), process.env.IGNORED_APPS, process.env.IGNORED_BUNDLE_IDS]
  .join(',')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const isIgnored = ({ id, name, bundleId }) =>
  ignored.some((i) => id === i || bundleId.toLowerCase() === i || name.toLowerCase().startsWith(i));
const dryRun = process.argv.includes('--dry-run');
// Démo : 3 faux changements sur Parkeur, 10 s d'écart, puis nettoyage.
const demo = process.argv.includes('--demo');
// Reposter le tableau même sans changement (bouton « refresh » du workflow).
const refresh = process.argv.includes('--refresh');

for (const [name, value] of Object.entries({ ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY })) {
  if (!value) throw new Error(`Variable manquante : ${name}`);
}
if (!dryRun && !DISCORD_WEBHOOK_URL) throw new Error('Variable manquante : DISCORD_WEBHOOK_URL');

/** Jeton App Store Connect (ES256, 10 min), signé sans dépendance. */
function ascToken({ issuerId, keyId, privateKey }) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${b64({
    iss: issuerId,
    iat: now,
    exp: now + 600,
    aud: 'appstoreconnect-v1',
  })}`;
  const key = createPrivateKey(privateKey.replace(/\\n/g, '\n'));
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}

/** Lecteur App Store Connect pour un compte. */
const ascClient = (account) => async (path) => {
  const res = await getWithRetry(`https://api.appstoreconnect.apple.com${path}`, {
    headers: () => ({ Authorization: `Bearer ${ascToken(account)}` }),
  });
  if (!res.ok) throw new Error(`App Store Connect ${res.status} sur ${path} : ${await res.text()}`);
  return res.json();
};
const asc = ascClient({ issuerId: ASC_ISSUER_ID, keyId: ASC_KEY_ID, privateKey: ASC_PRIVATE_KEY });

/** Clé du compte d'une app externe, ou null si absente ou incomplète. */
function externalAccount(name) {
  if (!name) return null;
  const [issuerId, keyId, privateKey] = ['ISSUER_ID', 'KEY_ID', 'PRIVATE_KEY'].map((k) =>
    process.env[`${name}_ASC_${k}`]?.trim()
  );
  if (issuerId && keyId && privateKey) return { issuerId, keyId, privateKey };
  console.warn(`::warning::Clé App Store Connect ${name} absente ou incomplète`);
  return null;
}

/** Version en ligne, version en cours et dernier build TestFlight d'une app. */
async function readApp(asc, appId) {
  const res = await asc(
    `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=10&include=build` +
      '&fields[appStoreVersions]=versionString,appVersionState,appStoreState,createdDate,build&fields[builds]=version'
  );
  const builds = new Map((res.included ?? []).filter((i) => i.type === 'builds').map((b) => [b.id, b.attributes.version]));
  const versions = res.data
    .map((v) => ({
      version: v.attributes.versionString,
      build: builds.get(v.relationships?.build?.data?.id) ?? null,
      state: v.attributes.appVersionState ?? v.attributes.appStoreState,
      createdDate: v.attributes.createdDate ?? '',
    }))
    .sort((a, b) => (a.createdDate < b.createdDate ? 1 : -1));
  // Dernier build envoyé (TestFlight) : version, numéro, état de traitement.
  const tf = await asc(
    `/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=1&include=preReleaseVersion` +
      '&fields[builds]=version,uploadedDate,processingState,preReleaseVersion&fields[preReleaseVersions]=version'
  );
  const build = tf.data?.[0];
  const preRelease = (tf.included ?? []).find((i) => i.type === 'preReleaseVersions');
  return {
    ...summarize(versions),
    testflight: build
      ? {
          version: preRelease?.attributes.version ?? null,
          build: build.attributes.version,
          state: build.attributes.processingState,
          uploadedDate: build.attributes.uploadedDate,
        }
      : null,
  };
}

// État précédent : { apps, boardMessageId } (ancien format : les apps seules).
const firstRun = !existsSync(STATE_FILE);
const saved = firstRun ? {} : JSON.parse(readFileSync(STATE_FILE, 'utf8'));
const stateKey = sealKey(ASC_PRIVATE_KEY);
const previous = Object.fromEntries(
  Object.entries(saved.apps ?? (saved.boardMessageId === undefined ? saved : {})).flatMap(([id, { sealed, ...app }]) => {
    if (!sealed) return [[id, app]];
    const details = unseal(stateKey, id, sealed);
    // Illisible (clé changée) : comme une app nouvelle, sans message.
    return details ? [[id, { ...app, ...details }]] : [];
  })
);
let boardMessageId = saved.boardMessageId ?? null;

const apps = (await asc('/v1/apps?limit=200&fields[apps]=name,bundleId')).data.filter(
  (a) => !isIgnored({ id: a.id, ...a.attributes })
);

const current = {};
for (const app of apps) {
  // Nom court d'apps.json, sinon le nom App Store (app pas encore renommée).
  const name = shortNames.get(app.id) ?? app.attributes.name;
  current[app.id] = { name, group: 'internal', ...(await readApp(asc, app.id)) };
}

// Apps externes (autres comptes) : tous les détails si on a la clé de leur
// compte, sinon la version en ligne sur l'App Store public. Une erreur ici ne
// fait jamais échouer le passage. Journaux publics : aucun statut n'y est écrit.
for (const ext of config.external ?? []) {
  const id = `ext:${ext.appStoreId}`;
  const base = { name: ext.name, group: 'external' };
  const account = externalAccount(ext.account);
  if (account) {
    try {
      current[id] = { ...base, ...(await readApp(ascClient(account), ext.appStoreId)) };
      continue;
    } catch (error) {
      console.warn(`::warning::${ext.name} : lecture App Store Connect impossible (${error.message.split(' sur ')[0]})`);
    }
  }
  const url = `https://itunes.apple.com/lookup?id=${ext.appStoreId}&country=${ext.country ?? 'fr'}`;
  const result = await getWithRetry(url)
    .then(async (res) => (res.ok ? (await res.json()).results?.[0] : null))
    .catch(() => null);
  if (!result) console.warn(`App externe introuvable sur l'App Store : ${ext.name} (${ext.appStoreId})`);
  const live = result ? { version: result.version, build: null } : (previous[id]?.live ?? null);
  if (!live && !previous[id]) continue;
  current[id] = { ...base, ...withoutAccess(previous[id], live) };
}

// --- Discord (webhook) : poster en récupérant l'id, supprimer ses messages.
async function discordPost(message) {
  const res = await fetch(`${DISCORD_WEBHOOK_URL}?wait=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  if (!res.ok) throw new Error(`Discord ${res.status} : ${await res.text()}`);
  return (await res.json()).id;
}
async function discordDelete(id) {
  if (!id) return;
  const res = await fetch(`${DISCORD_WEBHOOK_URL}/messages/${id}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) console.warn(`Discord : suppression de ${id} impossible (${res.status})`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

keepNewestExternal(previous, current);
/** Apps clientes suivies avec leur clé : détails chiffrés (dépôt public). */
const publicState = (apps) =>
  Object.fromEntries(
    Object.entries(apps).map(([id, app]) => {
      if (app.group !== 'external' || !hasDetails(app)) return [id, app];
      const { live, pending, testflight, ...rest } = app;
      return [id, { ...rest, sealed: seal(stateKey, id, { live, pending, testflight }) }];
    })
  );
const save = (apps) =>
  writeFileSync(STATE_FILE, JSON.stringify({ boardMessageId, apps: publicState(apps) }, null, 2) + '\n');

if (demo) {
  const id = Object.keys(current).find((k) => current[k].name === 'Parkeur');
  if (!id) throw new Error('Démo : Parkeur introuvable');
  const base = current[id];
  const steps = [
    { live: base.live, pending: { version: '1.1.53', build: '270', state: 'WAITING_FOR_REVIEW' } },
    { live: base.live, pending: { version: '1.1.53', build: '270', state: 'IN_REVIEW' } },
    { live: base.live, pending: { version: '1.1.53', build: '270', state: 'PENDING_DEVELOPER_RELEASE' } },
    { live: { version: '1.1.53', build: '270' }, pending: null },
  ];
  const demoMessages = [];
  let demoBoard = null;
  await discordDelete(boardMessageId); // le vrai tableau revient à la fin
  for (let i = 1; i < steps.length; i++) {
    const before = { ...current, [id]: { ...base, ...steps[i - 1] } };
    const after = { ...current, [id]: { ...base, ...steps[i] } };
    for (const change of diff(before, after)) {
      demoMessages.push(await discordPost(buildChangeMessage(change, { demo: true })));
    }
    await discordDelete(demoBoard);
    demoBoard = await discordPost(buildBoardMessage(after, new Date(), { demo: true }));
    console.log(`Démo : étape ${i}/3 postée`);
    if (i < steps.length - 1) await sleep(10_000);
  }
  await sleep(60_000);
  for (const m of [...demoMessages, demoBoard]) await discordDelete(m);
  boardMessageId = await discordPost(buildBoardMessage(current));
  save(firstRun ? current : previous); // la démo ne touche pas à l'état des apps
  console.log('Démo terminée : messages de démo supprimés, vrai tableau reposté.');
  process.exit(0);
}

const changes = diff(alignAccess(previous, current), current);
// Détails (TestFlight, review) devenus lisibles, ou plus lisibles : on reposte
// le tableau une fois, sans message par app.
const accessChanged = Object.entries(current).some(
  ([id, app]) => previous[id] && hasDetails(app) !== hasDetails(previous[id])
);
if (firstRun || changes.length > 0 || accessChanged || refresh) {
  if (dryRun) {
    for (const c of changes) console.log(JSON.stringify(buildChangeMessage(c), null, 2));
    console.log(JSON.stringify(buildBoardMessage(current), null, 2));
  } else {
    // Historique : un message court par changement, qui reste.
    for (const change of changes) await discordPost(buildChangeMessage(change));
    // Tableau : un seul dans le salon, toujours en bas.
    await discordDelete(boardMessageId);
    boardMessageId = await discordPost(buildBoardMessage(current));
  }
  console.log(
    firstRun
      ? 'Premier passage : tableau posté.'
      : changes.length
        ? `${changes.length} changement(s) posté(s).`
        : 'Tableau reposté.'
  );
} else {
  console.log(`Aucun changement (${Object.keys(current).length} apps).`);
}

if (!dryRun) save(current);
