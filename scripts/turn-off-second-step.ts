/* Turns the second step at sign-in off for one account (#7838), for someone who
   lost both their phone and their recovery codes. Check who is asking first:
   after this, the password alone is enough again.

       docker compose exec app node turn-off-second-step.mjs <email>

   or, from a source checkout: pnpm admin:second-step-off <email>

   Bundled into the production image like grant-admin.mjs, so it talks to
   Postgres through `pg` and imports nothing from the app. */

import { Pool } from "pg";

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  const url = process.env.DATABASE_URL;
  if (!email || !url) {
    console.error(
      email
        ? "DATABASE_URL is not set"
        : "Usage: node turn-off-second-step.mjs <email>   (or, from source: pnpm admin:second-step-off <email>)",
    );
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString: url });
  try {
    // One statement, so the account never has the one without the other.
    const { rows } = await pool.query<{ was_on: boolean }>(
      `with target as (select id, two_factor_enabled from "user" where email = $1),
            removed as (delete from two_factor where user_id in (select id from target)),
            updated as (update "user" set two_factor_enabled = false where id in (select id from target)),
            noted as (insert into security_event (target_user_id, action, new_value)
                      select id, 'account.second_step_off', 'operator' from target where two_factor_enabled)
       select coalesce(two_factor_enabled, false) as was_on from target`,
      [email],
    );
    if (rows.length === 0) {
      console.error(`No account with email ${email}.`);
      process.exitCode = 1;
      return;
    }
    console.log(
      rows[0].was_on
        ? `The second step is off for ${email}.`
        : `${email} had no second step. Nothing changed.`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Could not turn off the second step:", error);
  process.exitCode = 1;
});
