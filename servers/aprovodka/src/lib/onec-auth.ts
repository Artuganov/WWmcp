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
 * Люди (с 10.12.2026, «только через MS365»): шлюз кладёт `ru.letspack/onec_login` = UPN из OAuth MS365;
 * токен выпускается эмитентом ONEC_JWT_PEOPLE_ISSUER с sub = UPN, 1С находит пользователя по его ключу
 * сопоставления для этого эмитента (`authenticationUserPropertyName="matchingKey"` в default.vrd).
 *
 * Fail-closed: пользователь из _meta не в списке ONEC_JWT_USERS / UPN не из ONEC_JWT_PEOPLE_DOMAIN /
 * ключ не настроен — запрос НЕ выполняется (под сервисной учёткой ни агент, ни человек не пойдёт).
 *
 * Конфигурация:
 *   ONEC_JWT_KEY_FILE   путь к закрытому ключу RSA (PEM), подпись RS256.
 *   ONEC_JWT_ISSUER     iss — совпадает с issuer name в default.vrd (по умолчанию aprovodka.letspack).
 *   ONEC_JWT_AUDIENCE   aud — accessTokenRecepientName в default.vrd (по умолчанию ut-odata).
 *   ONEC_JWT_USERS      имена пользователей ИБ через запятую, которым можно выпускать токен.
 *   ONEC_JWT_TTL        время жизни токена, с (по умолчанию 600).
 *   ONEC_JWT_PEOPLE_ISSUER  iss для людей (по умолчанию aprovodka.letspack.ms365).
 *   ONEC_JWT_PEOPLE_DOMAIN  допустимый домен UPN людей (по умолчанию letspack.ru).
 *
 * Запретов для агентов на уровне aprovodka нет (10.12.2026): права — роли их пользователей в 1С.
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
export function signOneCToken(user: string, key: KeyObject, now = Math.floor(Date.now() / 1000), issuer?: string): { token: string; exp: number } {
  const ttl = Math.max(60, Math.min(3600, Number(env("ONEC_JWT_TTL", "600")) || 600));
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: issuer ?? env("ONEC_JWT_ISSUER", "aprovodka.letspack"),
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

/** Токен для человека по UPN MS365 (fail-closed). */
export function tokenForLogin(login: string): string {
  const domain = env("ONEC_JWT_PEOPLE_DOMAIN", "letspack.ru").toLowerCase();
  const upn = login.trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(upn) || !upn.endsWith("@" + domain)) {
    throw new Error(`Вход в 1С через Claude — только по корпоративной учётке MS365 (@${domain}); «${login}» не подходит. Запрос не выполнен.`);
  }
  const key = privateKey();
  if (!key) throw new Error("Вход в 1С по токену доступа не настроен (ONEC_JWT_KEY_FILE). Запрос не выполнен.");
  const now = Math.floor(Date.now() / 1000);
  const ck = "login:" + upn;
  const hit = tokenCache.get(ck);
  if (hit && hit.exp - now > 60) return hit.token;
  const t = signOneCToken(upn, key, now, env("ONEC_JWT_PEOPLE_ISSUER", "aprovodka.letspack.ms365"));
  tokenCache.set(ck, t);
  return t.token;
}

/** Кто идёт в 1С в этом вызове — для текста ошибки 401/403. */
export function callIdentity(): string | null {
  const ctx = currentAuditCtx();
  if (ctx?.onec_user) return `пользователь 1С «${ctx.onec_user}» (ИИ-агент)`;
  if (ctx?.onec_login) return `пользователь 1С, сопоставленный с ${ctx.onec_login}`;
  return null;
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
    const ctx = currentAuditCtx();
    const auth = ctx?.onec_user
      ? `Bearer ${tokenFor(ctx.onec_user)}`
      : ctx?.onec_login
        ? `Bearer ${tokenForLogin(ctx.onec_login)}`
        : `Basic ${this.basic}`;
    headers.set("Authorization", auth);
    return { ...req, headers };
  }

  invalidate(): void {
    const ctx = currentAuditCtx();
    if (ctx?.onec_user) tokenCache.delete(ctx.onec_user);
    if (ctx?.onec_login) tokenCache.delete("login:" + ctx.onec_login);
  }
}

/** Вызов идёт от ИИ-агента? */
export function agentCall(): { agent: string; user: string | null } | null {
  const ctx = currentAuditCtx();
  if (!ctx || (!ctx.agent && !ctx.onec_user)) return null;
  return { agent: ctx.agent ?? ctx.onec_user ?? "agent", user: ctx.onec_user };
}

// Агентам с 10.12.2026 разрешено всё, что разрешают их роли в 1С (проведение — Антон 17:31, пометка удаления и
// удаление — владелец «да» на все вопросы). Точка оставлена: новый запрет для агентов добавлять сюда.
export async function assertAgentWrite(
  _method: "POST" | "PATCH" | "DELETE",
  _path: string,
  _body: unknown,
  _readPosted?: (path: string) => Promise<unknown>,
): Promise<void> {
  return;
}

/** Сброс кэшей (тесты). */
export function resetOneCAuth(): void {
  keyCache = null;
  tokenCache.clear();
}
