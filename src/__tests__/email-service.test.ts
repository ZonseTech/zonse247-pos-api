import { getConfig } from '../config/app.config';
import { sendEmail, isEmailConfigured, EmailError } from '../services/email/email.service';

jest.mock('../config/app.config', () => ({ getConfig: jest.fn() }));

const baseConfig = {
    emailProvider: 'resend',
    resendApiKey: 're_test_key',
    emailFrom: 'Zonse247 POS <do-not-reply@zonse247.com>',
};

const useConfig = (overrides: Record<string, unknown> = {}) =>
    (getConfig as jest.Mock).mockReturnValue({ ...baseConfig, ...overrides });

const message = { to: 'owner@example.com', subject: 'Hello', text: 'Body' };

let fetchMock: jest.Mock;

beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    useConfig();
});

describe('email: Resend', () => {
    it('posts the email to Resend with the API key and returns its id', async () => {
        fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'email_123' }) });

        const result = await sendEmail(message);

        expect(result).toEqual({ sent: true, provider: 'resend', id: 'email_123' });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.resend.com/emails');
        expect(init.headers.Authorization).toBe('Bearer re_test_key');
        expect(JSON.parse(init.body)).toMatchObject({
            from: 'Zonse247 POS <do-not-reply@zonse247.com>',
            to: ['owner@example.com'],
            subject: 'Hello',
            text: 'Body',
        });
    });

    it('sends to several recipients and uses a custom sender when given', async () => {
        fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'email_456' }) });

        await sendEmail({ ...message, to: ['a@example.com', 'b@example.com'], from: 'Sales <sales@zonse247.com>' });

        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
            from: 'Sales <sales@zonse247.com>',
            to: ['a@example.com', 'b@example.com'],
        });
    });

    it('throws with Resend\'s reason when it rejects the email', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden', json: async () => ({ message: 'The domain is not verified' }) });

        await expect(sendEmail(message)).rejects.toThrow('Resend rejected the email (403): The domain is not verified');
    });

    it('throws when the request cannot reach Resend', async () => {
        fetchMock.mockRejectedValue(new Error('network down'));

        await expect(sendEmail(message)).rejects.toBeInstanceOf(EmailError);
    });

    it('throws when no API key is set', async () => {
        useConfig({ resendApiKey: '' });

        await expect(sendEmail(message)).rejects.toThrow('RESEND_API_KEY is not set');
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('email: configuration', () => {
    it.each(['none', '', 'smtp'])('sends nothing when EMAIL_PROVIDER is "%s"', async (provider) => {
        useConfig({ emailProvider: provider });

        const result = await sendEmail(message);

        expect(result.sent).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        [{ ...message, to: '' }, 'at least one recipient'],
        [{ ...message, subject: ' ' }, 'subject'],
        [{ to: 'a@example.com', subject: 'Hi' }, 'text or html body'],
    ])('rejects an incomplete email', async (input, reason) => {
        await expect(sendEmail(input as any)).rejects.toThrow(reason);
    });

    it('reports whether Resend is ready', () => {
        expect(isEmailConfigured()).toBe(true);
        useConfig({ resendApiKey: '' });
        expect(isEmailConfigured()).toBe(false);
        useConfig({ emailProvider: 'none' });
        expect(isEmailConfigured()).toBe(false);
    });
});
