/**
 * The PUBLIC half of Astrikos's subscription-signing key. Baked into the app so
 * a device can check a subscription key with no internet. Safe to commit — it
 * can only VERIFY keys, never make them. The private half is held by Astrikos
 * (scripts/license-key.mjs, licensing/ — never shipped). To rotate the key:
 * `node scripts/license-key.mjs init` and paste the new value here.
 */
export const LICENSE_PUBLIC_JWK = { kty: 'EC', crv: 'P-256', x: 'EksGIC-1VZ9xAUbHVNb0lI8mxw7LJNbPhZlCW2rVFbA', y: 'XbJJ74wAt7byVzBeoMiVZ1pYHGaz3xoCHLv65CH3-A4' } as const;
