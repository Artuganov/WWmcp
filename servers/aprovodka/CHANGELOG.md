# Changelog

## 4.28.0

### Minor Changes

- `get_event_log` (insider #q25l0): журнал регистрации 1С, только чтение — `POST /hs/aprovodka/eventlog` расширения
  MCP_Файлы (`ВыгрузитьЖурналРегистрации`, привилегированный режим). Отборы: окно date_from/date_to (время МСК,
  не больше 7 дней, по умолчанию 24 ч), user, event, metadata, data_type+data_ref, level, application,
  comment_contains; limit 200 (до 1000), от новых к старым. Валидация окна до вызова 1С.

## 4.27.0

### Minor Changes

- `set_original_state` (insider #qjtzo, Диадок → «В 1С»): состояние оригинала первичного документа — по умолчанию
  «Оригинал получен» — штатным `УчетОригиналовПервичныхДокументов.УстановитьНовоеСостояниеОригинала`
  (`POST /hs/aprovodka/originals/state`, как команда «Состояние оригинала» в списке): печатные формы + общее состояние,
  проверка права и проведённости. `dry_run` — только текущее состояние. Запись, под пользователем 1С вызова.
  Нужен HTTP-сервис расширения MCP_Файлы с методом originals/state.

## 4.26.0

### Minor Changes

- Подтверждение опасных операций по политике (insider 10506 п. 2.6, #qvlyy): `ONEC_APPROVAL_POLICY=people` при
  `ONEC_WRITE_MODE=off` — людям проведение/отмена, пометка удаления, удаление, `Posted` в PATCH и пакеты больше
  `ONEC_APPROVAL_BULK_MAX` (10) — через предпросмотр + `approve_write` + повтор вызова; агентам и служебным вызовам — как
  раньше. Предпросмотр, одобрение и токен отката привязаны к пользователю. Алерт approval — только `ONEC_ALERT_APPROVAL=1`.

## 4.25.0

### Minor Changes

- Взаимодействия (ТЗ ЦБ-00000172445, раздел 3): `set_interaction_subject` — предмет (интерес, заказ, претензия) на всю
  цепочку переписки штатным `Взаимодействия.ПриЗаписиПредметаИзФормы` (`POST /hs/aprovodka/interactions/subject`);
  `set_interaction_reviewed` — «Рассмотрено» до 50 писем штатным `Взаимодействия.УстановитьПризнакРассмотрено`
  (`POST /hs/aprovodka/interactions/reviewed`, предмет и папка не меняются). Оба — запись, под пользователем 1С вызова.
  Нужен HTTP-сервис расширения MCP_Файлы с методами interactions/*.

## 4.24.0

### Minor Changes

- Журнал аудита (insider 10506, #q5gu7): отказы шлюза mcp-gate (уровень, чужой объект, пауза/лимит агента, служебный
  инструмент) пишутся в тот же JSONL — `POST /internal/audit` (core: `internalRoutes`, закрыт `MCP_HTTP_SECRET`),
  строка `source:"gate"`, `status:"denied"`, тот же алерт.
- Алерты: в вебхук уходят поля `type, server, user, user_id, agent, tool` (бэкенд insider собирает текст для технического канала Telegram),
  `ONEC_ALERT_WEBHOOK_SECRET` → заголовок `X-MCP-Secret`, дедуп `ONEC_ALERT_DEDUP_MIN` (10 мин) по типу + пользователю,
  токены из текста вырезаются.
- Долгие отчёты: `run_report` ждёт `wait_seconds` (25 с), иначе `status:"running"` + `job_id`; новый `get_report_result(job_id)`.
  Таймаут формирования по умолчанию 10 минут (`ONEC_REPORT_TIMEOUT_MS`).
- README: раздел «Права и аудит»; `docs/letspack-шпаргалка-claude-1c.md` — шпаргалка сотрудникам и таблица отчётов первой волны.

## 4.23.0

### Minor Changes

- Папки в карточке присоединённых файлов владельца (договор, документ, партнёр…), #qnpw7: `attach_file` с `folder`
  (вложенная — через «/») и `create_folders=true` создаёт недостающую папку; без `create_folders` — ошибка со списком
  имеющихся и подсказкой. Папку находит/создаёт HTTP-сервис MCP_Файлы (`/add` с `folder`/`folder_ref`/`create_folders`)
  ДО записи файла — файл сразу ложится в папку, без PATCH. Старое расширение — по-прежнему поиск + PATCH по OData.
- Новый `create_file_folder(owner_type, owner_ref_key, folder)` — `/hs/mcpfiles/folder`, при 404 — группа по OData.
- `create_folders` стал необязательным: для раздела «Файлы» по умолчанию true (как было), для папок карточки — false.
- «Access violation!» (нарушение прав доступа в английской локали сеанса по токену) объясняется как нехватка прав, а не сбой.

## 4.21.0

### Minor Changes

- Типовые отчёты 1С (insider 10506, этап 3): `list_reports` (список отчётов на СКД с правом у текущего пользователя;
  `report=` — варианты, параметры, поля отбора) и `run_report` (штатное формирование `СкомпоноватьРезультат` в HTTP-сервисе
  расширения `/hs/aprovodka`, `ONEC_REPORTS_SERVICE`; период/параметры/отборы; ответ — строки ячеек с лимитом `max_rows`
  и `truncated` или xlsx по ссылке temp-downloads). Под пользователем 1С вызывающего (токен доступа). `ONEC_REPORT_TIMEOUT_MS` (300 с).
- `oneCServiceRead` — POST в HTTP-сервис только для чтения (мимо write-safety, без повтора).

## 4.19.2

### Patch Changes

- Человек, которого 1С не нашла по токену (HTTP 400 «User identification…»), получает понятную ошибку «в 1С не настроен вход через Claude».

## 4.19.1

### Patch Changes

- Отказ 1С под личным пользователем (человек/агент) показывается как есть: HTTP-код, текст и код 1С («Access denied», код 20)
  с разъяснением (права/RLS, не токен). Раньше npm-core писал «Токен истёк или неверен».
- count_entities: если `$inlinecount` запрещён правами/RLS — подсчёт выборкой Ref_Key страницами (потолок COUNT_FALLBACK_MAX),
  при отказе на странице — `partial: true` и честная пометка.

## 4.19.0

### Minor Changes

- Люди через шлюз — под своим пользователем 1С: `_meta` `ru.letspack/onec_login` (UPN MS365) → токен доступа эмитента
  `ONEC_JWT_PEOPLE_ISSUER` (по умолчанию `aprovodka.letspack.ms365`), `sub` = UPN; 1С находит пользователя по ключу
  сопоставления. Домен UPN — `ONEC_JWT_PEOPLE_DOMAIN`. 401/403 под личным пользователем — понятная ошибка, без фолбэка на MCP.
- ИИ-агентам разрешены пометка удаления и удаление (права — роли их пользователей в 1С).
- mcp-core: `MCP_HTTP_SECRET` — без заголовка `X-MCP-Secret` `/mcp` отвечает 401; лимит тела `HTTP_BODY_LIMIT` (10mb) в коде.
- Запись в 1С: таймаут `ONEC_WRITE_TIMEOUT_MS` (по умолчанию 120 с), повтор только у чтения (core из форка).

## 4.18.1

### Patch Changes

- ИИ-агентам разрешены проведение, отмена проведения и правка проведённых документов (решение заказчика 10.12.2026).
  Запрещены по-прежнему DELETE и поле `DeletionMark` (пометка удаления).

## 4.18.0

### Minor Changes

- ИИ-агенты ходят в 1С под своим пользователем ИБ (insider 10506, этап 2): шлюз mcp-gate кладёт в `_meta`
  `ru.letspack/onec_user` (имя пользователя ИБ) и `ru.letspack/agent` (код агента). Запрос уходит с токеном
  доступа 1С (JWT RS256, `sub` = имя пользователя ИБ, проверка — `<accessTokenAuthentication>` в default.vrd).
  Настройка: `ONEC_JWT_KEY_FILE`, `ONEC_JWT_ISSUER`, `ONEC_JWT_AUDIENCE`, `ONEC_JWT_USERS`, `ONEC_JWT_TTL`.
  Fail-closed: пользователя нет в `ONEC_JWT_USERS` или нет ключа — запрос в 1С не выполняется.
  Люди (без `onec_user`) — по-прежнему Basic сервисной учётки.
- Агенту запрещены в нижней точке записи: проведение/отмена (`/Post`, `/Unpost`), DELETE, поля
  `DeletionMark`/`Posted` в теле, изменение проведённого документа.
- В журнале аудита `user_1c` = фактический пользователь 1С, `agent` = код агента.

## 4.17.0

### Minor Changes

- Журнал аудита ВСЕХ вызовов инструментов (`ONEC_AUDIT_DIR`, файлы `audit-YYYY-MM-DD.jsonl`, 0600).
  Строка на вызов: `request_id`, `session_id`, `user` (из `_meta` шлюза mcp-gate: `ru.letspack/user`,
  `…/client`, `…/request_id`, `…/admin`), `user_1c`, `client`, `server` (`ONEC_AUDIT_SERVER`), `tool`,
  `args` (секреты → `***`, base64/содержимое файлов → размер + sha256), `status`
  (`ok|error|denied|approval_required`), `error`, `duration_ms`, `result_size`, `write`
  (entity, Ref_Key, op_hash, поля, before/after). События write-safety ложатся в тот же файл
  (`kind: write_event`) с тем же `request_id`.
- Пишущие инструменты — fail-closed: строка `phase: start` не записалась → в 1С не ходим.
  Чтение при сбое журнала выполняется, уходит алерт.
- Алерты на вебхук `ONEC_ALERT_WEBHOOK` (form `message=`, релей Telegram): отказ по правам,
  запрос подтверждения, сбой журнала, всплеск записей (> `ONEC_ALERT_BURST_WRITES`, по умолчанию 50, за 10 мин).
- Инструмент `get_audit_log` (только при `ONEC_AUDIT_DIR`; выполняется только с `_meta` admin=true от шлюза):
  фильтры по датам, user, tool, entity, Ref_Key, status, request_id; лимит до 2000.

## 4.12.0

### Minor Changes

- Раздел «Файлы»: папки `Catalog_ПапкиФайлов` и файлы `Catalog_Файлы` с версиями.

  `attach_file` пишет через HTTP-сервис расширения `MCP_Файлы` (`/hs/mcpfiles/add`), то
  есть штатным БСП: файл ложится в том, у файла папки появляется версия и
  `ТекущаяВерсия`. Новые параметры `folder_path` (недостающие папки создаются,
  `create_folders=false` — ошибка) и `on_conflict` (`error` по умолчанию для папок,
  `new_version`, `skip`). Нет расширения (404) — обычные вложения пишутся по-старому
  в ИБ, файлы папок не пишутся.

  `list_attached_files` / `get_attached_file` / `find_attached_files` /
  `export_attached_files` понимают `owner_type = Catalog_ПапкиФайлов`; содержимое
  отдаётся по текущей версии, из тома — с диска или через `/hs/mcpfiles/content`.
  У `find_attached_files` отбор `folder_ref` / `folder_path` с подпапками. Новый
  инструмент `list_file_folders` — дерево папок со счётчиками файлов.

  Попутно: счётчики инструментов в тестах и `server.json` приведены к факту
  (они отстали ещё на 4.6–4.11), убран лишний `+` в описании `export_attached_files`.

## 4.11.1

### Patch Changes

- Исправлена молчаливая потеря данных при обходе страниц.

  Ответ инструмента режется по бюджету символов, чтобы остаться валидным JSON.
  Подсказка `next_skip` при этом считалась ДО обрезки: она показывала на конец
  запрошенной страницы, хотя в ответ уезжала лишь её часть. Клиент, идущий по
  подсказке, перепрыгивал через всё отброшенное — и не получал об этом ни ошибки,
  ни признака. Поле `returned` врало тем же способом, а `has_more` оставался
  `false`, если 1С отдала ровно столько, сколько просили.

  На живой базе из 1185 строк регистра доезжал 321 документ, и страница,
  построенная на них, выглядела рабочей.

  Теперь обрезка — такой же признак продолжения, как и лишняя запись при
  `probeTop`: `has_more` поднимается, а `returned` и `next_skip` считаются по
  тому, что реально уехало в ответ.

## 4.3.0

### Minor Changes

- cef09b5: Русские подсказки в ошибках 1С

  Разбор ошибок 1С дописывал к сообщению строку `Suggestion:` с англоязычной подсказкой — последнее место, где продукт обращался к пользователю не по-русски. Переведены все десять шаблонов, запасной вариант и краткие формулировки категорий; метка стала `Подсказка:`.

  Тексты взяты из таблицы раздела 10.1 руководства, поэтому документ и продукт теперь совпадают дословно, а не «переводом по смыслу». Идентификаторы категорий (`object_not_found`, `field_required` и прочие) остались английскими — это машинные значения.

## 4.2.0

### Minor Changes

- beff721: Русские описания всех инструментов

  Краткие описания, которые MCP-клиент показывает пользователю, переведены на русский язык — раньше англоязычными были все, кроме `get_config_preset`. Английские токены API сохранены (`OData`, `$filter`, `Catalog_*`, `Ref_Key`, имена инструментов).

  Изменение видимое: описания инструментов — это то, что читает модель при выборе вызова, и то, что видит пользователь в клиенте.

## 4.1.0

Фаза 2: пресеты конфигураций подключены, закрыт техдолг discovery, регистр бухгалтерии
получил виртуальные таблицы. **32 → 34 инструмента.**

### Security

- **Исправлена инъекция в `get_accumulation_balance`.** Аргумент `condition` вклеивался
  в сырой путь: `escapeODataString` закрывал кавычку, но не `?` и `#`, а парсер URL внутри
  `fetch` считает их разделителями. Значение с `?$format=xml` перебивало собственный
  `$format=json` инструмента, а `#` обрезал запрос. Достижимо любой строкой, пришедшей
  от модели. Новый `buildVirtualTablePath` добавляет URL-слой экранирования поверх
  OData-слоя; регрессия закрыта тестом.

### Added

- **`get_config_preset`** — курированные схемы стандартных конфигураций (БП 3.0 / УТ 11 /
  ЗУП 3.1 / ERP 2): типовые имена сущностей, готовые примеры и ловушки конкретной
  конфигурации. Работает офлайн, без `ONEC_BASE_URL`. Каждая сущность помечена
  `confidence`: `verified` — имя встречено в цитируемом источнике, `common` — типовое имя
  из практики, первоисточником не подтверждённое. Инструмент и его тесты существовали
  с 4.0.0, но `registerPresetTools` никто не вызывал — снаружи его не было.
- **`get_accounting_balance`** — виртуальные таблицы регистра бухгалтерии (`Balance`,
  `Turnovers`, `BalanceAndTurnovers`, `RecordsWithExtDimensions`, `ExtDimensions`).
  Раньше не покрывались ничем: `buildODataPath` прогоняет имя сущности через
  `encodeURIComponent` и убивает `/`, `=`, `,`, `:`, поэтому вызов было не выразить даже
  через `odata_query`. Таблицы оборотов Дт/Кт сознательно не включены — их точное имя
  (`DrCrTurnover` либо `DrCrTurnovers`) ни в одном прочитанном источнике не зафиксировано;
  сверяйте по `get_metadata` своей базы.

### Changed

- **`list_entities` научился остальным префиксам.** Фильтр `type` знал только `Catalog_`,
  `Document_`, `AccumulationRegister_`, `InformationRegister_` и `Report_`; регистры
  расчёта и бухгалтерии, планы, константы и журналы доставались лишь обходом
  `type="all"`. Теперь `registers` покрывает все четыре вида регистров, добавлены
  `charts` (все три `ChartOf*`), `constants`, `journals`. Это снимало главный барьер для
  ЗУП, где суммы живут в `CalculationRegister_*`. Планы обмена, бизнес-процессы и задачи
  по-прежнему только через `type="all"` — так и сказано в описании.
- **Имена сущностей стали симметричными.** Инструменты разошлись в трёх конвенциях:
  одни требовали полное `Catalog_Номенклатура`, другие голое `ЦеныНоменклатуры`, и лишь
  `get_constant` принимал обе формы. Теперь обе формы работают в справочниках,
  документах, регистрах и пакетных операциях. Полностью обратно совместимо.
- `get_register` бросает понятную ошибку, если префикс в `register_name` противоречит
  `register_type`, вместо молчаливой склейки `AccumulationRegister_InformationRegister_…`.
- Промпт `inventory-database` начинается с `get_config_preset` и пользуется фильтрами
  `list_entities` вместо ручной группировки по префиксам.
- **README документирует v4.** Режимы `ONEC_WRITE_MODE`, инструменты `approve_write` /
  `rollback_write`, аудит-леджер и пресеты снаружи не были описаны вообще.

### Tests

119 → 143. Среди новых — проверка, что каждый зарегистрированный инструмент посчитан
`countRegisteredTools` (счётчик дублировался в восьми местах и мог разъезжаться молча,
не уронив ни одного теста), и регрессионный сторож на инъекцию выше.

## 4.0.0

### Renamed

The package is renamed from `@theyahia/1c-rest-mcp` to **`@theyahia/aprovodka`**. The old package is
deprecated and frozen at 3.2.0.

Reason is regulatory, not technical: «1С» is a registered trademark and its use in a product **name**
is prohibited without the vendor's consent (Infostart publication rules § 2.2.11). The old name
blocked both publication on Infostart and certification for «1С:Совместимо».

### Breaking Changes

- **Package name:** `@theyahia/1c-rest-mcp` → `@theyahia/aprovodka`.
- **Binary:** `1c-rest-mcp` → `aprovodka`.
- **Server name in the MCP handshake:** `1c-rest-mcp` → `aprovodka`.
- **MCP Registry id:** `io.github.theYahia/1c-rest-mcp` → `io.github.theYahia/aprovodka`.
- **Smithery slug:** `1c-rest-mcp` → `aprovodka`.

### Unchanged — no config migration needed

All 32 tool names, their arguments and return shapes, the 3 prompts, the `ONEC_*` env vars and the
`1C_*` backward-compat aliases are untouched. Existing configuration keeps working; only the command
that launches the server changes.

### Fixed

- `repository.url` pointed at `theYahia/mcp-servers`, archived since April. Now points at
  `theYahia/WWmcp`, where the code actually lives.

## 3.2.0

### Minor Changes

- ec77db5: Add batch operations + change-tracking + improved 1C error parsing.

  **New tools (5):**

  - `batch_create_documents` — create N documents (1..100) in parallel with concurrency cap and per-item success/failure reporting.
  - `batch_update_catalog_items` — PATCH N catalog items by `Ref_Key` in parallel.
  - `batch_query` — run N OData GET queries (1..50) in parallel.
  - `poll_changes_since` — pull-mode change tracking using `$filter` on a date field; returns `next_cursor` for the next poll.
  - `list_subscriptions` — explicit no-op that documents the absence of native 1C webhooks and points the LLM at the polling tool.

  **Improved 1C error parsing** (`src/lib/errors.ts`):

  - Detects 10 common 1C error categories from Russian error messages: `object_not_found`, `field_required`, `type_mismatch`, `permission_denied`, `posting_failed`, `deletion_locked`, `invalid_guid`, `session_locked`, `validation_failed`, `unknown`.
  - Extracts messages from both JSON `odata.error` envelopes and XML Atom envelopes.
  - Enriches every error thrown by `oneCGet` / `oneCPost` / `oneCPatch` / `oneCDelete` with an English recovery suggestion that the LLM can act on.

  **Research notes:**

  - 1C OData does **not** support the `$batch` multipart endpoint — verified via [Infostart community](https://forum.infostart.ru/forum15/topic272942/). Batch ops are implemented as client-side parallel dispatch with concurrency cap.
  - 1C OData has **no** webhook or event-subscription mechanism. Only polling is possible. `list_subscriptions` is shipped as an explicit no-op to prevent LLMs from hallucinating subscribe flows.

  **Tests:** 32 → 62 (added 30 tests across 3 new files: `batch.test.ts`, `error-parsing.test.ts`, `change-tracking.test.ts`).

  **Backwards compatibility:** fully backward-compatible. All 9 existing tools, env vars, and module names unchanged. New modules (`batch`, `changes`) registered by default and filterable via `ONEC_SERVICES`.

- 9846fb0: Expand 1c-rest-mcp from 9 to 26 tools, driven by confirmed RU search demand (Wordstat ~40k/mo for «1С api» + 467/mo for «mcp сервер для 1с»). All new tools are optional modules, filterable via `ONEC_SERVICES`; the existing 9 tools are unchanged.

  - **documents**: `post_document`, `unpost_document` (OData bound actions Post/Unpost), `delete_document`
  - **catalogs**: `create_catalog_item`, `update_catalog_item` (CRUD parity with documents)
  - **registers**: `write_information_register`, `get_accumulation_balance` (virtual `Balance` method)
  - **accounting** (new module): `get_accounting_register`
  - **constants** (new module): `get_constant`, `set_constant`
  - **shortcuts** (new module): `find_by_description`, `get_by_key`, `count_entities`, `set_deletion_mark`, `get_recent_documents`
  - **meta**: `get_metadata` (raw EDMX), `describe_entity` (field list via sample record)

  Inherits core security hardening: tool output sanitization and the SSRF origin guard now protect `get_report`. Write/posting tools follow the 1C OData 3.0 spec and should be validated against a target configuration's `$metadata`.

- 3c1f791: Add `get_document_lines` — read a document's tabular section (строки / табличная часть, e.g. Товары, Услуги) by `Ref_Key` via OData `$expand`. Previously tabular rows were only reachable through a hand-written `$expand` in `odata_query`/`get_documents`. The tabular-section name is configuration-specific; discover it with `get_metadata` / `describe_entity`.
- 1754505: Add three MCP prompts — guided multi-tool workflows that ship with the package (no separate skill install), so any MCP client can invoke them:

  - `inventory-database` — map an unfamiliar 1C base (entities → counts → key fields).
  - `find-and-post-document` — find a document, show its fields and tabular lines, then post it **only after explicit human confirmation**.
  - `reconcile-balances` — reconcile accumulation-register остатки against the underlying movements and report discrepancies.

### Patch Changes

- 5363941: Harden OData input handling against `$filter`/path injection.

  - `get_document_by_number` now escapes single quotes in `number` (`escapeODataString`) so a quote can't break out of the OData string literal.
  - `buildKeyedPath` validates `Ref_Key` as a GUID and throws a clear error otherwise — making injection through the key impossible for every keyed operation (post/unpost/delete/update document, update catalog item, `get_by_key`, `set_deletion_mark`). `update_document` now routes through `buildKeyedPath` instead of hand-building the keyed path.
  - New shared zod field schemas (`refKeySchema`, `odataDate`, `odataDateTime`) validate Ref_Key/date inputs at the MCP boundary with actionable messages; applied to every `ref_key`, `get_document_by_number.date`, and `get_accumulation_balance.period`.
  - Centralised the single-quote escaping that was duplicated inline in `find_by_description` and `get_accumulation_balance`.

  Test coverage raised from 37 to 55 cases: all previously-untested handlers, the injection-escaping path, the GUID guard, and schema validation.

- c3d1203: Fix server-version drift, stale docs, and an incomplete-rebuild bug.

  - The version reported on the MCP handshake (`server.ts`) and on the `/health` endpoint (`index.ts`) had drifted apart (`3.1.0` vs a stale `2.0.0`); both now derive from a single `VERSION` constant so they can't desync again.
  - Updated the `index.ts` module docstring and the README header to reflect 26 tools across 9 modules (were stale at "9 tools").
  - `clean` script now also removes `tsconfig.tsbuildinfo`. With `composite: true`, the incremental build state lives outside `dist/`, so `rm -rf dist` alone left it stale and `tsc` would silently skip re-emitting unchanged tool files — producing a partial `dist/` (the cause of the `2.0.0`/`3.1.0` split in old builds). A clean build now emits all 9 tool modules.

- Updated dependencies [80fc973]
  - @theyahia/mcp-core@1.1.0

## 3.0.0

### Major Changes

- 54cb308: Production-grade rewrite (v3.0.0 line). Promoted from `pipeline/finance/` to `servers/` workspace. Now built on `@theyahia/mcp-core` (`BaseHttpClient` + `BasicAuthStrategy` + `runServer` dual transport).

  Breaking changes:

  - HTTP env var renamed: `PORT` → `HTTP_PORT`
  - Removed separate HTTP binary `1c-rest-mcp-http`; use `1c-rest-mcp --http` or `HTTP_PORT=…`
  - Single `bin` entrypoint (`dist/index.js`); `dist/http.js` removed
  - Tool errors now return MCP-spec `CallToolResult` with `isError: true`

  Tool names, arguments, return formats, and `ONEC_*` env vars are unchanged. Backward-compat aliases `1C_*` still accepted.

## 2.0.0 — 2026-04-22

Production-grade rewrite. Promoted from `pipeline/finance/` to `servers/` workspace with full integration into `@theyahia/mcp-core`.

### Breaking

- **HTTP transport env var renamed:** `PORT=3000` → `HTTP_PORT=3000`.
- **Removed separate HTTP binary:** `1c-rest-mcp-http` no longer exists. Use `1c-rest-mcp --http` or `HTTP_PORT=3000 1c-rest-mcp`.
- **Removed `dist/http.js`:** single `bin` entrypoint via `dist/index.js`.
- **Internal client class:** rewritten on top of `@theyahia/mcp-core`'s `BaseHttpClient` + `BasicAuthStrategy`. Public functional API (`oneCGet`, `oneCPost`, `oneCPatch`, `buildODataPath`) unchanged.
- **Error responses:** tool errors now return MCP-spec `CallToolResult` with `isError: true` (via `withErrorHandling`) instead of throwing. Compatible with all MCP clients.

### Added

- Streamable HTTP transport via `@theyahia/mcp-core`'s `runServer` — includes session management (`mcp-session-id`), CORS, graceful shutdown, `GET /health` endpoint.
- Structured JSON logging via `createLogger("1c-rest-mcp")`.
- ErrorCategory-based error responses (validation / auth / rate_limit / not_found / server_error / timeout) with self-recovery hints for the LLM.
- English README with cross-IDE configuration (Claude Desktop, Cursor, Windsurf, VS Code Copilot).

### Improved

- Auth, retries, timeouts, and response parsing now share the battle-tested `BaseHttpClient` implementation used by 12 other production servers.
- Tests (`tests/client.test.ts`, `tests/server.test.ts`, `tests/tools.test.ts`) — vitest with mock fetch, covering all 9 tool handlers and backward-compat env var aliases.
- `tsconfig.json` now extends the workspace `tsconfig.base.json` (consistent compiler options across all packages).

### Unchanged

- Tool names, arguments, return formats — fully backward-compatible.
- `ONEC_BASE_URL`, `ONEC_LOGIN`, `ONEC_PASSWORD` env vars (and `1C_*` backward-compat aliases).
- `ONEC_SERVICES` module filtering (catalogs, documents, registers, reports, odata, meta).
- npm package name `@theyahia/1c-rest-mcp`.

---

## 1.2.1 — 2026-04-06

Last release of the v1.x line. See git history for details.
