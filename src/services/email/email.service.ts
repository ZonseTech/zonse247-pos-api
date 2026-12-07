import { getConfig } from '../../config/app.config';

export type EmailProvider = 'resend' | 'none';

export interface EmailMessage {
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string;
    from?: string;
}

export interface EmailResult {
    sent: boolean;
    provider: EmailProvider;
    id?: string;
    reason?: string;
}

export class EmailError extends Error {
    constructor(message: string, public readonly status?: number) {
        super(message);
        this.name = 'EmailError';
    }
}

const RESEND_URL = 'https://api.resend.com/emails';
const REQUEST_TIMEOUT_MS = 15000;

export function getEmailProvider(): EmailProvider {
    return (getConfig().emailProvider || '').trim().toLowerCase() === 'resend' ? 'resend' : 'none';
}

export function isEmailConfigured(): boolean {
    return getEmailProvider() === 'resend' && !!getConfig().resendApiKey;
}

function recipients(to: string | string[]): string[] {
    return (Array.isArray(to) ? to : [to]).map((r) => r.trim()).filter(Boolean);
}

function validate(message: EmailMessage): void {
    if (recipients(message.to).length === 0) throw new EmailError('Email needs at least one recipient');
    if (!message.subject?.trim()) throw new EmailError('Email needs a subject');
    if (!message.text && !message.html) throw new EmailError('Email needs a text or html body');
}

/**
 * Send an email through Resend's HTTPS API (EMAIL_PROVIDER=resend), which
 * works on hosts that block SMTP ports. With no provider configured nothing
 * is sent and `sent` is false; a failed send throws an EmailError.
 */
export async function sendEmail(message: EmailMessage): Promise<EmailResult> {
    validate(message);
    if (getEmailProvider() === 'none') {
        return { sent: false, provider: 'none', reason: 'Email is not configured (set EMAIL_PROVIDER=resend)' };
    }

    const config = getConfig();
    if (!config.resendApiKey) throw new EmailError('RESEND_API_KEY is not set');

    let response: Response;
    try {
        response = await fetch(RESEND_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                from: message.from || config.emailFrom,
                to: recipients(message.to),
                subject: message.subject,
                text: message.text,
                html: message.html,
                reply_to: message.replyTo,
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new EmailError(`Resend request failed: ${(error as Error).message}`);
    }

    const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
    if (!response.ok) {
        throw new EmailError(
            `Resend rejected the email (${response.status}): ${body.message || body.name || response.statusText}`,
            response.status
        );
    }
    return { sent: true, provider: 'resend', id: body.id };
}
