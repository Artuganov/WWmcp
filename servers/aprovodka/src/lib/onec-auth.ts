/**
 * Под каким пользователем 1С выполнить запрос (insider 10506, этап 2 — ИИ-агенты).
 *
 * По умолчанию — сервисная учётка ONEC_LOGIN / ONEC_PASSWORD (HTTP Basic), как раньше.
 * Если шлюз mcp-gate положил в _meta вызова `ru.letspack/onec_user` (это делается только
 * для ИИ-агентов: «Агент продаж», «Агент закупок»), запрос уходит под этим пользователем ИБ
 * с токеном доступа (JWT, платформа ≥ 8.3.21): публикация 1С проверяет подпись открытым
 * ключом из default.vrd (`<accessTokenAuthentication>`), `sub` = имя пользователя ИБ.
 * Пароли пользователей-агентов нигде не хранятся.
 *
 * Fail-closed: пользователь из _meta не в списке ONEC_JWT_USERS или ключ не настроен —
 * запрос НЕ выполняется (под сервисной учёткой агент не пойдёт никогда).
 *
 * Конфигурация:
 *   ONEC_JWT_KEY_FILE   путь к закрытому ключу RSA (PEM), подпись RS256.
 *   ONEC_JWT_ISSUER     iss — совпадает с issuer name в default.vrd (по умолчанию aprovodka.letspack).
 *   ONEC_JWT_AUDIENCE   aud — accessTokenRecepientName в default.vrd (по умолчанию ut-odata).
 *   ONEC_JWT_USERS      имена пользователей ИБ через запятую, которым можно выпускать токен.
 *   ONEC_JWT_TTL        время жизни токена, с (по умолчанию 600).
 *
 * Плюс запреты для агента (`ru.letspack/agent` или onec_user): удалять и ставить/снимать пометку удаления
 * нельзя — проверка в самой нижней точке записи (client.ts → assertAgentWrite). Проведение разрешено (10.12.2026).
 */

import { createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AuthStrategy } from "@theyahia/mcp-core";
import { currentAuditCtx } from "./audit.js";

function env(k: string, d = ""): string {
  return (process.env[k] ?? d).trim();
}

export function jwtUsers(): Set<string> {
  return new Set(
    env("ONEC_JWT_USERS")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  );
}

let keyCache: { path: string; key: KeyObject } | null = null;
function privateKey(): KeyObject | null {
  const path = env("ONEC_JWT_KEY_FILE");
  if (!path) return null;
  if (keyCache?.path === path) return keyCache.key;
  const key = createPrivateKey(readFileSync(path));
  keyCache = { path, key };
  return key;
}

const b64u = (b: Buffer | string): string =>
  Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Подписать токен доступа 1С для пользователя ИБ. Экспортирован для тестов. */
export function signOneCToken(user: string, key: KeyObject, now = Math.floor(Date.now() / 1000)): { token: string; exp: number } {
  const ttl = Math.max(60, Math.min(3600, Number(env("ONEC_JWT_TTL", "600")) || 600));
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: env("ONEC_JWT_ISSUER", "aprovodka.letspack"),
    sub: user,
    aud: env("ONEC_JWT_AUDIENCE", "ut-odata"),
    iat: now,
    nbf: now - 30,
    exp: now + ttl,
    jti: randomUUID(),
  };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const sig = sign("sha256", Buffer.from(data), key);
  return { token: `${data}.${b64u(sig)}`, exp: payload.exp };
}

const tokenCache = new Map<string, { token: string; exp: number }>();

/** Токен для пользователя из контекста или ошибка (fail-closed). */
export function tokenFor(user: string): string {
  if (!jwtUsers().has(user)) {
    throw new Error(
      `Запрос от имени пользователя 1С «${user}» не разрешён на этом сервере (нет в ONEC_JWT_USERS). ` +
        "Под сервисной учёткой агент не выполняется — обратитесь к администратору.",
    );
  }
  const key = privateKey();
  if (!key) {
    throw new Error(
      `Вход в 1С пользователем «${user}» по токену доступа не настроен (ONEC_JWT_KEY_FILE). Запрос не выполнен.`,
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const hit = tokenCache.get(user);
  if (hit && hit.exp - now > 60) return hit.token;
  const t = signOneCToken(user, key, now);
  tokenCache.set(user, t);
  return t.token;
}

/** Basic для сервисной учётки, Bearer-JWT для пользователя из контекста вызова. */
export class PerCallOneCAuth implements AuthStrategy {
  readonly type = "onec-per-call";
  private readonly basic: string;

  constructor(login: string, password: string) {
    this.basic = Buffer.from(`${login}:${password}`).toString("base64");
  }

  async authenticate(req: RequestInit): Promise<RequestInit> {
    const headers = new Headers(req.headers);
    const user = currentAuditCtx()?.onec_user;
    headers.set("Authorization", user ? `Bearer ${tokenFor(user)}` : `Basic ${this.basic}`);
    return { ...req, headers };
  }

  invalidate(): void {
    const user = currentAuditCtx()?.onec_user;
    if (user) tokenCache.delete(user);
  }
}

/** Вызов идёт от ИИ-агента? */
export function agentCall(): { agent: string; user: string | null } | null {
  const ctx = currentAuditCtx();
  if (!ctx || (!ctx.agent && !ctx.onec_user)) return null;
  return { agent: ctx.agent ?? ctx.onec_user ?? "agent", user: ctx.onec_user };
}

// Антон 10.12.2026 17:31: «Проведение агентам разрешено, отдельно запрещать не нужно». Пометка удаления и удаление
// пока закрыты (решения не было) — обратимо снимается здесь и в шлюзе (AGENT_FORBIDDEN_TOOLS).
const FORBIDDEN_FIELDS = ["DeletionMark"];

/**
 * Запреты для агента в нижней точке записи: удаление (DELETE) и пометка удаления (поле DeletionMark).
 * Проведение, отмена проведения и правка проведённых документов разрешены. Бросает ошибку — запись не выполняется.
 */
export async function assertAgentWrite(
  method: "POST" | "PATCH" | "DELETE",
  _path: string,
  body: unknown,
  _readPosted?: (path: string) => Promise<unknown>,
): Promise<void> {
  const a = agentCall();
  if (!a) return;
  const who = `ИИ-агент (${a.user ?? a.agent})`;
  if (method === "DELETE") {
    throw new Error(`${who}: удаление объектов 1С агенту запрещено. Оставьте задачу человеку.`);
  }
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const bad = FORBIDDEN_FIELDS.filter((f) => f in (body as Record<string, unknown>));
    if (bad.length) {
      throw new Error(`${who}: пометку удаления (${bad.join(", ")}) агенту ставить и снимать нельзя — только человек.`);
    }
  }
}

/** Сброс кэшей (тесты). */
export function resetOneCAuth(): void {
  keyCache = null;
  tokenCache.clear();
}
