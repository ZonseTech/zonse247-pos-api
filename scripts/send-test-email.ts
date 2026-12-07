/**
 * Send one test email through the configured provider (EMAIL_PROVIDER in .env).
 *
 *   npx tsx scripts/send-test-email.ts --to=you@example.com
 */
import 'dotenv/config';
import { initializeConfig, getConfig } from '../src/config/app.config';
import { sendEmail, getEmailProvider, isEmailConfigured } from '../src/services/email/email.service';

const to = process.argv.find((a) => a.startsWith('--to='))?.slice('--to='.length);

async function main() {
    if (!to) {
        console.error('Usage: npx tsx scripts/send-test-email.ts --to=you@example.com');
        process.exit(1);
    }

    initializeConfig();
    console.log(`Provider : ${getEmailProvider()}`);
    console.log(`From     : ${getConfig().emailFrom}`);
    console.log(`Ready    : ${isEmailConfigured() ? 'yes' : 'no (missing key or credentials)'}`);

    const result = await sendEmail({
        to,
        subject: 'Zonse247 email test',
        text: `This is a test email from the Zonse247 API (${new Date().toISOString()}).`,
    });
    console.log(result.sent ? `Sent ✓  id: ${result.id}` : `Not sent: ${result.reason}`);
}

main().catch((e) => {
    console.error(`Failed: ${e.message}`);
    process.exit(1);
});
