import crypto from 'node:crypto';

// Prints fresh random keys for .env. Never commit the output.
const key = () => crypto.randomBytes(32).toString('base64');
console.log(`# Generated ${new Date().toISOString()} - keep secret, do not commit
QR_SIGNING_KEY=${key()}
SELFIE_ENCRYPTION_KEY=${key()}
FIELD_ENCRYPTION_KEY=${key()}`);
