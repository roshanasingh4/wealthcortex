// Create an administrator from the command line: the way to get the first sign-in on a server that must not be
// seeded with demo data.
//
//   npm run admin:create -w server -- --login asha --name "Asha Rao" [--email asha@example.com]
//   docker compose -f docker-compose.prod.yml run --rm app node src/cli/create-admin.js --login asha --name "Asha Rao"
//
// The password is never taken from the command line (arguments show up in process lists and shell history):
//   - typed at the prompt (not echoed, asked twice) when run in a terminal;
//   - or read from standard input when it is piped (one line);
//   - or taken from WC_ADMIN_PASSWORD.
// WC_ADMIN_LOGIN, WC_ADMIN_NAME and WC_ADMIN_EMAIL may be used instead of the flags.
//
// It refuses when the login exists, when the password does not meet the administrator policy, and — unless
// --additional is passed — when the database already has an active administrator (who can create users in the app).
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../auth.js';
import { insert, pool, withTx } from '../db.js';
import { audit } from '../lib/audit.js';
import { passwordProblem } from '../lib/password.js';

export class Refused extends Error {}

/** Flags of the command line. Throws Refused on anything unknown and on any attempt to pass a password. */
export function parseArgs(argv) {
  const out = { additional: false };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (/^--?(password|pass|pw)$/i.test(flag)) throw new Refused('Do not pass the password on the command line. Type it at the prompt, pipe it on standard input, or set WC_ADMIN_PASSWORD.');
    if (flag === '--additional') out.additional = true;
    else if (flag === '--login' || flag === '--name' || flag === '--email') {
      const value = inline ?? argv[++i];
      if (value === undefined || value === '') throw new Refused(`${flag} needs a value`);
      out[flag.slice(2)] = value;
    } else throw new Refused(`Unknown option ${flag}. Options: --login, --name, --email, --additional`);
  }
  return out;
}

const LOGIN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/**
 * Create the administrator. Returns the new user row (without the hash). Throws Refused with a sentence for the
 * operator when the input is not acceptable.
 */
export async function createAdmin({ login, name, email = null, password, additional = false }) {
  const loginName = String(login ?? '').trim().toLowerCase();
  if (!LOGIN.test(loginName)) throw new Refused('The login must be 2 to 64 characters: lower-case letters, digits, dot, dash or underscore.');
  const fullName = String(name ?? '').trim();
  if (!fullName || fullName.length > 200) throw new Refused('Give the person\'s name with --name (up to 200 characters).');
  const mail = email ? String(email).trim() : null;
  if (mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Refused('The email address is not valid.');
  const problem = passwordProblem(password, { login: loginName, name: fullName, email: mail, roles: ['admin'] });
  if (problem) throw new Refused(`The password is not acceptable: ${problem}.`);
  const password_hash = await hashPassword(password);
  return withTx(async (tx) => {
    // One at a time, so that two runs cannot both pass the checks below.
    await tx.query('select pg_advisory_xact_lock(727275)');
    if ((await tx.query('select 1 from app_user where lower(login) = $1', [loginName])).rowCount) throw new Refused(`A user with the login "${loginName}" already exists.`);
    const { rows: [{ n }] } = await tx.query("select count(*)::int as n from app_user where active and 'admin' = any(roles)");
    if (n > 0 && !additional) throw new Refused(`This database already has ${n} active administrator(s). They can create users in the app (Administration, Users). To add another administrator from here anyway, pass --additional.`);
    const user = await insert(tx, 'app_user', { login: loginName, name: fullName, email: mail, roles: ['admin'], password_hash, password_changed_at: new Date() });
    await audit(tx, null, 'app_user', user.id, 'create', null, { login: user.login, name: user.name, email: user.email, roles: user.roles, source: 'command line (admin:create)' });
    return { id: user.id, login: user.login, name: user.name, email: user.email, roles: user.roles };
  });
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let asked = false;
    // Print the question, then swallow what is typed instead of echoing it.
    rl._writeToOutput = (text) => {
      if (!asked) process.stderr.write(text);
      else if (text.includes('\n') || text.includes('\r')) process.stderr.write('\n');
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    asked = true;
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Refused('Cancelled.'));
    });
  });
}

async function readStdinLine() {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 4096) break;
  }
  return data.split(/\r?\n/)[0];
}

/** Where the password comes from: WC_ADMIN_PASSWORD, else a hidden prompt (terminal), else piped standard input. */
async function obtainPassword(env) {
  if (env.WC_ADMIN_PASSWORD) return env.WC_ADMIN_PASSWORD;
  if (process.stdin.isTTY) {
    const first = await promptHidden('Password for the new administrator (not shown): ');
    const second = await promptHidden('Type it again: ');
    if (first !== second) throw new Refused('The two passwords are not the same. Nothing was created.');
    return first;
  }
  const piped = await readStdinLine();
  if (!piped) throw new Refused('No password given. Type it at the prompt (run in a terminal), pipe it on standard input, or set WC_ADMIN_PASSWORD.');
  return piped;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const login = args.login ?? env.WC_ADMIN_LOGIN;
  const name = args.name ?? env.WC_ADMIN_NAME;
  if (!login || !name) throw new Refused('Usage: admin:create --login <login> --name "<full name>" [--email <address>] [--additional]');
  const password = await obtainPassword(env);
  const user = await createAdmin({ login, name, email: args.email ?? env.WC_ADMIN_EMAIL ?? null, password, additional: args.additional });
  console.log(`Created administrator "${user.login}" (${user.name}). Sign in, then create a login for every other person under Administration, Users.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main()
    .catch((err) => {
      console.error(err instanceof Refused ? err.message : `Could not create the administrator: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
