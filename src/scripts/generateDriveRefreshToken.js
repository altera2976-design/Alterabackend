/**
 * One-time helper script to generate GOOGLE_OAUTH_REFRESH_TOKEN
 * so uploaded CRM files (Quotations, PDFs, Tasks, Employee Docs) save directly
 * into your Google Drive account (using its 15GB+ quota instead of 0-byte Service Account).
 *
 * Usage:
 *   cd backend
 *   npm run drive:token
 */
require('dotenv').config();
const http = require('http');
const readline = require('readline');
const { URL } = require('url');
const { google } = require('googleapis');

const CALLBACK_PORT = 53682;
const REDIRECT_URI =
  (process.env.GOOGLE_OAUTH_REDIRECT_URI || '').trim() ||
  `http://localhost:${CALLBACK_PORT}/oauth2callback`;

const SCOPES = ['https://www.googleapis.com/auth/drive'];

function askQuestion(rl, promptText) {
  return new Promise((resolve) => rl.question(promptText, (ans) => resolve(ans.trim())));
}

function formatGB(bytes) {
  if (!bytes || Number.isNaN(Number(bytes))) return 'Unlimited / Unknown';
  return `${(Number(bytes) / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('\n============================================================');
  console.log('   Google Drive OAuth2 Refresh Token Generator (Altera CRM)');
  console.log('============================================================\n');
  console.log(`Required Redirect URI in Google Cloud Console:\n  ${REDIRECT_URI}\n`);

  let clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  let clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();

  if (!clientId) {
    clientId = await askQuestion(rl, 'Enter GOOGLE_OAUTH_CLIENT_ID: ');
  } else {
    console.log(`Using GOOGLE_OAUTH_CLIENT_ID from .env (${clientId.slice(0, 16)}...)`);
  }

  if (!clientSecret) {
    clientSecret = await askQuestion(rl, 'Enter GOOGLE_OAUTH_CLIENT_SECRET: ');
  } else {
    console.log('Using GOOGLE_OAUTH_CLIENT_SECRET from .env');
  }

  if (!clientId || !clientSecret) {
    console.error('\n❌ Both Client ID and Client Secret are required.');
    rl.close();
    process.exit(1);
  }

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, REDIRECT_URI);
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  console.log('\n1. Open this URL in your browser and sign in with altera2976@gmail.com:\n');
  console.log(authUrl);
  console.log('\n2. Waiting for Google redirect on', REDIRECT_URI, '(or paste the ?code=... below)...\n');

  const code = await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled || !val) return;
      settled = true;
      try { server.close(); } catch {}
      resolve(val);
    };

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url, `http://localhost:${CALLBACK_PORT}`);
        const authCode = reqUrl.searchParams.get('code');
        if (authCode) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>✅ Google Drive Authorized!</h2><p>You can close this tab and return to the terminal.</p>');
          finish(authCode);
        } else {
          res.writeHead(400);
          res.end('Missing authorization code.');
        }
      } catch {
        res.writeHead(500);
        res.end('Error parsing callback.');
      }
    });

    server.on('error', () => {
      // Port busy — user can still paste code manually
    });

    server.listen(CALLBACK_PORT, '127.0.0.1');

    rl.question('Or paste authorization code manually here and press Enter: ', (manual) => {
      const cleaned = manual.trim();
      if (cleaned) {
        try {
          if (cleaned.startsWith('http')) {
            const parsed = new URL(cleaned);
            finish(parsed.searchParams.get('code') || cleaned);
          } else {
            finish(cleaned);
          }
        } catch {
          finish(cleaned);
        }
      }
    });
  });

  rl.close();

  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);

  if (!tokens.refresh_token) {
    console.error('\n⚠️ Google did not return a refresh_token. Revoke previous app access at https://myaccount.google.com/permissions and run again.');
    process.exit(1);
  }

  // Verify Drive access & check real quota
  const drive = google.drive({ version: 'v3', auth: oauth2Client });
  const about = await drive.about.get({ fields: 'user(displayName,emailAddress),storageQuota' });
  const user = about.data?.user || {};
  const quota = about.data?.storageQuota || {};

  console.log('\n✅ Successfully connected to Google Drive!');
  console.log(`   Account : ${user.displayName || ''} <${user.emailAddress || ''}>`);
  console.log(`   Storage : ${formatGB(quota.usage)} used / ${formatGB(quota.limit)} total\n`);

  console.log('Add these 3 variables to backend/.env AND Render -> Environment Variables:\n');
  console.log(`GOOGLE_OAUTH_CLIENT_ID=${clientId}`);
  console.log(`GOOGLE_OAUTH_CLIENT_SECRET=${clientSecret}`);
  console.log(`GOOGLE_OAUTH_REFRESH_TOKEN=${tokens.refresh_token}\n`);
}

main().catch((err) => {
  console.error('\n❌ Failed to generate refresh token:', err.message);
  process.exit(1);
});
