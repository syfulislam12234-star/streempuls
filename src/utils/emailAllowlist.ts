export const ALLOWED_EMAIL_DOMAINS = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com'];

const EMAIL_DOMAIN_ERROR = 'Only Gmail, Yahoo, Outlook, and Hotmail email addresses are allowed.';

export function validateAllowedEmailDomain(email: string): string | null {
  const domain = email.trim().toLowerCase().split('@').pop();
  return domain && ALLOWED_EMAIL_DOMAINS.includes(domain) ? null : EMAIL_DOMAIN_ERROR;
}