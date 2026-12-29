// Chiffrement des détails des apps clientes dans state.json : le dépôt est
// public, leurs reviews et builds TestFlight ne doivent pas y être lisibles.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';

/** Clé de chiffrement dérivée d'un secret existant (rien de plus à configurer). */
export const sealKey = (secret) => Buffer.from(hkdfSync('sha256', secret.trim(), '', 'app-status:state', 32));

/**
 * Chiffre une valeur JSON (AES-256-GCM), liée à `id`. L'IV vient du contenu :
 * même contenu = même résultat, donc pas de commit quand rien ne change.
 * Complété à 512 caractères pour que la longueur ne trahisse pas le statut.
 */
export function seal(key, id, value) {
  const text = JSON.stringify(value).padEnd(512);
  const iv = createHmac('sha256', key).update(`${id}\0${text}`).digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/** Déchiffre ; null si illisible (clé changée, contenu abîmé). */
export function unseal(key, id, sealed) {
  try {
    const raw = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(id))
      .setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}
