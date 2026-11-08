# Backup & business continuity (HRIS checklist #83)

## What protects the data

| Layer | What it covers | Who runs it |
|---|---|---|
| Supabase daily backups | Whole Postgres database. Free plan: daily, 1-day window. Pro: 7 days; add **Point-in-Time Recovery** for restores to any second. | Automatic (Supabase → Project → Database → Backups) |
| APAY offline copy | Every table as JSON (APAY → Settings → Backup & continuity → **Download full backup**). Passwords, reset tokens and device keys are never included. | HR — monthly and right after each payroll release |
| Vercel | API and app code are redeployable from git at any time. | Developer |

Recommended: upgrade to Supabase Pro with PITR before go-live (payroll data changes every cut-off), and keep the monthly offline copies encrypted (e.g. a password-protected 7-Zip archive) in a company drive the HR head controls, separate from Supabase.

## Recovery targets

- **RPO** (data you can lose): ≤ 24 h with daily backups; minutes with PITR.
- **RTO** (time to be back up): ≤ 4 h — restore Supabase, redeploy, check.

## Restore — whole database (Supabase)

1. Supabase → Project → Database → Backups → pick the backup (or PITR time) → **Restore**. The project is read-only while it runs.
2. When done, open `GET /health` on the API and sign in to APAY as HR.
3. Check the latest payroll period, today’s DTR and Settings → Audit trail look right.
4. Anything entered after the backup time (filings, punches, payroll steps) must be redone; device punches are re-sent by asking the vendor software to re-sync that day.

## Restore — from an APAY offline copy

Use this when Supabase itself is unavailable or a backup is too old. Restoring re-creates rows exactly as exported.

1. Create a new Supabase project; put its connection strings in `aznar-api/.env` (`DATABASE_URL`, `DIRECT_URL`).
2. `npm run db:migrate` (creates empty tables).
3. Load the JSON tables in dependency order — `shifts, holidays, settings, vessels, employees, users, biometric_devices, …` — then the rest. Every user’s password hash is missing, so after loading run a password reset for each staff account (APAY → Forgot password) and have employees use AZONE “Forgot password”.
4. Register biometric devices again (new keys) and update the vendor software.
5. Point Vercel’s `DATABASE_URL` at the new project and redeploy.

## If APAY or the API is down on a payroll day

- Time records keep accumulating on the biometric devices; they re-send when the API is back.
- The last released payroll register (CSV) and bank file can be used to pay manually; record any manual run as a one-time entry next cut-off.
- Tell employees through the company group chat; AZONE shows the last synced data once it’s back.

## Checklist (HR, monthly)

- [ ] Download the full backup from APAY Settings and store it encrypted off-site.
- [ ] Look at Settings → Backup & continuity: “Last offline copy” should be under 31 days.
- [ ] Look at Settings → Biometric devices: each device pushed in the last day.
- [ ] Once a quarter, test a restore into a spare Supabase project.
