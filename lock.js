'use strict';
// Verrou facultatif de l'écran par Face ID / Touch ID (clé d'accès WebAuthn, propre à l'appareil).
// Il cache l'application à quelqu'un qui a le téléphone déverrouillé en main ; il ne chiffre pas les données.

const randomBytes = n => crypto.getRandomValues(new Uint8Array(n));
const toBase64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromBase64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function biometricsAvailable() {
  try { return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); } catch { return false; }
}
// Crée la clé et renvoie son identifiant. Lève NotAllowedError si la personne annule.
async function createBiometricKey() {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: randomBytes(32),
    rp: { name: 'Mes recettes' },
    user: { id: randomBytes(16), name: 'Verrou Mes recettes', displayName: 'Verrou Mes recettes' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
    timeout: 60000,
  } });
  return toBase64(cred.rawId);
}
async function checkBiometrics(id) {
  const res = await navigator.credentials.get({ publicKey: {
    challenge: randomBytes(32),
    allowCredentials: [{ type: 'public-key', id: fromBase64(id), transports: ['internal'] }],
    userVerification: 'required',
    timeout: 60000,
  } });
  // Bit « user verified » : le visage ou le doigt (ou le code de l'appareil) a bien été vérifié.
  return (new Uint8Array(res.response.authenticatorData)[32] & 4) !== 0;
}
