export const adminSession = Symbol("admin playground session");
export type PlaygroundAuth = string | typeof adminSession;

type Resource = "chat/completions" | "images" | "embeddings";

export async function postPlayground(auth: PlaygroundAuth, resource: Resource, body: unknown, signal: AbortSignal, accept?: string) {
  const admin = auth === adminSession;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (accept) headers.Accept = accept;
  if (!admin) headers.Authorization = `Bearer ${auth}`;
  const response = await fetch(`${admin ? "/api/admin/playground" : "/v1"}/${resource}`, {
    method: "POST",
    credentials: !admin && resource === "embeddings" ? "omit" : "same-origin",
    headers, body: JSON.stringify(body), signal,
  });
  if (admin && response.status === 401 && response.headers.get("X-Admin-Session-Expired") === "1") {
    window.location.href = "/login";
  }
  return response;
}
