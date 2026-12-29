// Requêtes de lecture avec nouvelles tentatives : une erreur passagère ne doit
// pas faire échouer le passage (et envoyer un mail d'échec GitHub).

// App Store Connect renvoie parfois un 401 (plus rarement un 403) avec un jeton
// pourtant valide, au milieu d'un passage : on réessaie aussi dans ce cas. Une
// clé vraiment invalide échoue toujours, après la dernière tentative.
const RETRYABLE = new Set([401, 403, 408, 429]);
const isRetryable = (status) => RETRYABLE.has(status) || status >= 500;

/**
 * GET avec nouvelles tentatives (une par délai de `delays`). `headers` est une
 * fonction, rappelée à chaque tentative (jeton neuf). Rend la dernière réponse,
 * même en erreur ; lève la dernière erreur réseau.
 */
export async function getWithRetry(
  url,
  { headers = () => ({}), delays = [2_000, 5_000, 10_000], timeout = 20_000, fetchImpl = fetch } = {}
) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= delays.length;
    let reason;
    try {
      const res = await fetchImpl(url, { headers: headers(), signal: AbortSignal.timeout(timeout) });
      if (last || !isRetryable(res.status)) return res;
      reason = res.status;
      await res.body?.cancel();
    } catch (error) {
      if (last) throw error;
      reason = error.cause?.code ?? error.message;
    }
    console.warn(`Nouvelle tentative ${attempt + 1}/${delays.length} (${reason}) : ${new URL(url).pathname}`);
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
}
