#!/usr/bin/env node
/**
 * railway-api.js — Helper GraphQL para la API pública de Railway.
 *
 * Cubre lo que la CLI `railway` no expone (backups, límites de gasto,
 * lectura de volumes, variables).
 *
 * Uso:
 *   node scripts/railway-api.js project
 *   node scripts/railway-api.js vars [serviceId]
 *   node scripts/railway-api.js backups
 *   node scripts/railway-api.js limits
 *   node scripts/railway-api.js deployments
 *
 * Config: usa las variables de .creds.env (RAILWAY_API_TOKEN, RAILWAY_PROJECT_ID, ...)
 * El token debe ser de tipo WORKSPACE (rlwy_wksp_...) o ACCOUNT (rlwy_...).
 *
 * NOTA: backups y usage limits requieren un ACCOUNT token.
 */

const fs = require('fs');
const path = require('path');

// --- carga .creds.env si existe (sin exportar a otros procesos) ---
const credsPath = path.join(__dirname, '..', '.creds.env');
if (fs.existsSync(credsPath)) {
  for (const raw of fs.readFileSync(credsPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const TOKEN = process.env.RAILWAY_API_TOKEN;
const PROJECT = process.env.RAILWAY_PROJECT_ID || 'b5b0b2ec-2f95-4a55-bba4-a0f57105906e';
const ENV = process.env.RAILWAY_ENV_ID || 'ca9424fc-74b1-45e1-bd2f-73dff9272370';
const BACKEND = process.env.RAILWAY_BACKEND_SERVICE_ID || '5e904dc4-fa1e-471a-8f43-e0c266f89619';
const POSTGRES = process.env.RAILWAY_POSTGRES_SERVICE_ID || '96757e2c-1d38-4889-bc2e-dfadddca341b';
const VOL_UPLOADS = process.env.RAILWAY_VOLUME_UPLOADS_ID || '54999509-4303-4253-98f0-f75fc7da2964';
const VOL_POSTGRES = process.env.RAILWAY_VOLUME_POSTGRES_ID || '808612c5-420a-495a-b2eb-64db5cf1c93c';
const URL = 'https://backboard.railway.com/graphql/v2';

if (!TOKEN) {
  console.error('Falta RAILWAY_API_TOKEN. Cargá .creds.env o exportalo.');
  process.exit(1);
}

async function q(query, variables = {}) {
  const r = await fetch(URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) {
    throw new Error(j.errors.map(e => e.message).join(' | ') +
      (j.errors[0].extensions?.code === 'INTERNAL_SERVER_ERROR'
        ? '\n   (probablemente el token es de workspace y la operación requiere un ACCOUNT token)'
        : ''));
  }
  return j.data;
}

const cmds = {
  async project() {
    const d = await q(`query($p:String!){ project(id:$p){
      id name
      services { edges { node { id name } } }
      environments { edges { node { id name } } }
      volumes { edges { node { id name } } }
    } }`, { p: PROJECT });
    const p = d.project;
    console.log(`Proyecto: ${p.name}  (${p.id})`);
    console.log('Servicios:'); (p.services?.edges || []).forEach(e => console.log(`  ${e.node.name.padEnd(12)} ${e.node.id}`));
    console.log('Entornos:'); (p.environments?.edges || []).forEach(e => console.log(`  ${e.node.name.padEnd(12)} ${e.node.id}`));
    console.log('Volumes:'); (p.volumes?.edges || []).forEach(e => console.log(`  ${e.node.name.padEnd(12)} ${e.node.id}`));
  },

  async vars(serviceId) {
    const d = await q(`query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
      { p: PROJECT, e: ENV, s: serviceId || BACKEND });
    const v = d.variables || {};
    console.log(`${Object.keys(v).length} variables:`);
    Object.keys(v).sort().forEach(k => {
      const val = String(v[k]);
      const secret = /SECRET|PASSWORD|TOKEN|KEY/i.test(k);
      console.log(`  ${k.padEnd(30)} = ${secret ? val.slice(0, 6) + '…' : val}`);
    });
  },

  async deployments() {
    const d = await q(`query($p:String!,$e:String!){ deployments(first:10, input:{projectId:$p, environmentId:$e}){ edges { node { id status createdAt serviceId staticUrl } } } }`,
      { p: PROJECT, e: ENV });
    (d.deployments.edges || []).forEach(x => {
      const n = x.node;
      console.log(`  ${String(n.status).padEnd(12)} ${n.serviceId}  ${n.staticUrl || '-'}`);
    });
  },

  async backups() {
    for (const [name, vol] of [['uploads', VOL_UPLOADS], ['postgres', VOL_POSTGRES]]) {
      try {
        await q(`mutation($kinds:[VolumeInstanceBackupScheduleKind!]!,$v:String!){ volumeInstanceBackupScheduleUpdate(kinds:$kinds, volumeInstanceId:$v) }`,
          { kinds: ['DAILY', 'WEEKLY'], v: vol });
        console.log(`  OK  ${name}: DAILY + WEEKLY`);
      } catch (e) { console.log(`  ERR ${name}: ${e.message}`); }
    }
  },

  async limits() {
    for (const [name, id, mem, cpu] of [['backend', BACKEND, 1, 1], ['Postgres', POSTGRES, 2, 2]]) {
      try {
        await q(`mutation($input:ServiceInstanceLimitsUpdateInput!){ serviceInstanceLimitsUpdate(input:$input) }`,
          { input: { environmentId: ENV, serviceId: id, memoryGB: mem, vCPUs: cpu } });
        console.log(`  OK  ${name}: ${mem} GB RAM / ${cpu} vCPU`);
      } catch (e) { console.log(`  ERR ${name}: ${e.message}`); }
    }
  },
};

(async () => {
  const cmd = process.argv[2] || 'project';
  const fn = cmds[cmd];
  if (!fn) {
    console.error(`Comando desconocido: ${cmd}`);
    console.error('Disponibles: ' + Object.keys(cmds).join(', '));
    process.exit(1);
  }
  try { await fn(process.argv[3]); }
  catch (e) { console.error('ERROR:', e.message); process.exit(1); }
})();
