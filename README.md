# Kokogram

Веб-мессенджер, курсовая работа по курсу «Технологии разработки качественного программного обеспечения» (СПбПУ, ВШПИ, 2026).

**Команда:** Псарев А. С., Никифоров А. В., Зинаков С. С., Соболевский М. А., Ананьев А. М.
**Преподаватель:** Маслаков А. П.

## О проекте

Kokogram позволяет вести личные и групповые чаты, общаться, делиться файлами и GIF.
Работает в веб-браузере.

Архитектура: API Gateway и пять сервисов (пользователей, чатов, сообщений, онлайн-статусов, GIF) на Python/FastAPI; PostgreSQL, Redis, RabbitMQ, SeaweedFS; Giphy API как внешняя зависимость. Клиент на HTML/CSS/JavaScript.

## Документация

- FS-спецификация: `docs/FS-spec.pdf`
- HLD: `docs/HLD.pdf`

## Структура репозитория

```
Kokogram/
├── .github/
│   └── pull_request_template.md  # шаблон описания PR
├── docs/  # FS и HLD (PDF)
├── shared/  # общий пакет kokogram_shared: время, идентификаторы, токены, формат ошибок
├── db/  # миграции Alembic (общие для всех сервисов)
├── web/  # веб-клиент (HTML, CSS, JavaScript)
│   ├── index.html
│   ├── css/
│   └── js/
├── gateway/  # API Gateway
├── users/  # сервис пользователей
├── chats/  # сервис чатов
├── messages/  # сервис сообщений
├── presence/  # сервис онлайн-статусов
├── gif/  # сервис GIF
├── .editorconfig
├── .gitignore
└── README.md
```

### Структура сервиса

Каждый сервис (`users`, `chats`, `messages`, `presence`, `gif`) устроен одинаково и повторяет слои из HLD §5.1:

```
<сервис>/
├── app/
│   ├── main.py  # создание приложения FastAPI, GET /health
│   ├── api/  # входящий слой: роутеры, схемы Pydantic, обработчики событий
│   ├── services/  # бизнес-логика (без импорта FastAPI, SQLAlchemy, httpx)
│   ├── ports/  # интерфейсы (typing.Protocol)
│   └── adapters/  # реализации портов: БД, Redis, S3, HTTP, RabbitMQ
├── tests/
│   ├── unit/  # модульные тесты
│   └── integration/  # интеграционные тесты
└── requirements.txt
```

### API Gateway

В Gateway нет бизнес-логики, поэтому вместо `services/` у него свои папки:

```
gateway/app/
├── main.py
├── api/  # проксирующие роутеры, WebSocket-эндпоинт, POST /internal/ws/deliver
├── routing/  # RouteTable: соответствие префикса пути сервису
├── ws/  # реестр WebSocket-соединений, протокол канала
├── ports/  # интерфейсы клиентов к другим сервисам
└── adapters/  # реализации клиентов на httpx
```

### Общий пакет `shared/`

Абстракции времени, идентификаторов и токенов и единый формат ошибок
(HLD §4.1, §5.3) лежат в `shared/` и подключаются ко всем сервисам, включая Gateway.
Пакет называется `kokogram-shared` (для pip), импортируется как `kokogram_shared`.

```
shared/
├── pyproject.toml
└── kokogram_shared/
    ├── clock.py  # Clock, SystemClock, FakeClock (advance, set)
    ├── ids.py  # IdGenerator, UuidGenerator, SequentialIdGenerator
    ├── tokens.py  # TokenGenerator, SecretsTokenGenerator, FixedTokenGenerator
    ├── errors.py  # ErrorCode, AppError, формат {error: {code, message, details}}
    ├── url_signer.py  # UrlSigner (подпись и проверка временных ссылок, HLD §1.5)
    ├── logging.py  # JSON-логирование в stdout с контекстом request_id и user_id
    ├── fastapi_handlers.py  # register_error_handlers(app)
    └── fastapi_middleware.py  # RequestContextMiddleware, setup_observability(app, service)
```

- Сервисы не вызывают `datetime.now()`, `uuid4()`, `secrets`, `random`, `time.sleep`
  напрямую: зависят от `Clock`, `IdGenerator`, `TokenGenerator` и получают их
  через конструктор. Прямые вызовы разрешены только в реализациях внутри `shared`.
- В продакшене подставляются `SystemClock`, `UuidGenerator`, `SecretsTokenGenerator`,
  в тестах `FakeClock`, `SequentialIdGenerator`, `FixedTokenGenerator`.

Пакет подключён ко всем сервисам строкой `-e ../shared[fastapi]` в их `requirements.txt`.

### Правила

- Бизнес-логика находится только в `services/`; роутеры и обработчики событий её не содержат.
- Всё внешнее (БД, кэш, брокер, хранилище, другие сервисы) сервис получает через порты, реализации лежат в `adapters/`.
- У каждого сервиса свой `requirements.txt`.
- Пустые папки хранятся через `.gitkeep`; когда в папке появляется реальный файл, `.gitkeep` удаляется.

## Запуск

### Требования

- Python 3.12 (рекомендуется 3.12.10)
- Docker и Docker Compose
- `make`
---

### Шаг 1. Инфраструктура

Все команды управления контейнерами выполняются **из корня проекта**:

```bash
cp .env.example .env  # один раз перед первым запуском
make up  # поднять инфраструктуру и дождаться готовности (healthy)
make up-full  # собрать и поднять всю систему (инфраструктура, сервисы, Gateway и Web)
make start  # поднять всю систему без пересборки образов
make ps  # статус контейнеров
make logs s=seaweedfs  # логи сервиса (без s — логи всех)
make down  # остановить контейнеры (данные сохраняются)
make clean  # остановить и удалить данные (volumes)
make help  # список всех команд
```

Порты: PostgreSQL `5432`, Redis `6379`, RabbitMQ `5672` (панель `15672`), SeaweedFS S3 `8333` (Filer UI `8888`), Giphy-заглушка `8090`, API Gateway `8000`, веб-клиент HTTPS `8443` (`WEB_HTTPS_PORT`, HTTP `8080` редиректит на HTTPS).
При старте контейнера `web` автоматически генерируется самоподписанный TLS 1.2/1.3 сертификат (для работы `https://` и `wss://`); при необходимости можно подмонтировать свой сертификат в `/etc/nginx/certs/tls.crt` и `/etc/nginx/certs/tls.key`, а для прямого TLS на `gateway` — задать `SSL_CERTFILE` и `SSL_KEYFILE`.
Режим отказа Giphy: `POST http://localhost:8090/__admin/fail?enabled=true` (выключить: `enabled=false`).
Если в `.env` задать `GIPHY_API_KEY`, сервис `gif` автоматически переключится с локальной заглушки `giphy-stub` на `https://api.giphy.com`.

Веб-интерфейс SeaweedFS Filer доступен на [http://localhost:8888](http://localhost:8888).
Он позволяет просматривать файлы хранилища; S3 buckets находятся в `/buckets/`.
Init-контейнер `s3-init` создаёт bucket из `S3_BUCKET`, если его ещё нет.
По умолчанию это `kokogram`; его содержимое можно открыть по адресу
[http://localhost:8888/buckets/kokogram/](http://localhost:8888/buckets/kokogram/).
Filer уже запускается командой `server -s3`; отдельный контейнер для UI не нужен.
Порт UI опубликован только на `127.0.0.1`.

Если стандартный порт занят, создайте игнорируемый Git файл `docker-compose.local.yml`.
Makefile автоматически добавляет его к основной конфигурации. Например:

```yaml
services:
  postgres:
    ports: !override
      - "127.0.0.1:55432:5432"
```

`!override` заменяет весь список портов и требует Docker Compose 2.24.4 или новее.
Для локального сервиса и миграций задайте
`POSTGRES_PORT=55432` в `.env`; внутри контейнеров адрес остаётся `postgres:5432`.
Прямой вызов `docker compose -f docker-compose.test.yml` не подключает локальный
файл автоматически: добавьте `-f docker-compose.local.yml` или используйте `make`.

---

### Шаг 2. Миграции БД

Один Alembic на все сервисы (подробности в `db/README.md`). Для применения миграций нужно установить зависимости из `db/requirements.txt` в виртуальное окружение и запустить команды **из корня проекта** при поднятой инфраструктуре:

```bash
# Установка зависимостей миграций (один раз)
pip install -r db/requirements.txt

# Применение и откат миграций
make migrate
make migrate-down
```

---

### Шаг 3. Запуск конкретного сервиса локально

Каждый сервис разрабатывается и запускается изолированно. Запуск нужного сервиса (например, `users`):

```bash
cd users

# Создание и активация venv сервиса (один раз)
python -m venv .venv
source .venv/Scripts/activate  # Git Bash на Windows (для macOS/Linux: source .venv/bin/activate)

# Установка зависимостей сервиса
pip install -r requirements.txt

# Вернуться в корень и загрузить настройки (Bash, shell-совместимый .env)
cd ..
set -a
source .env
set +a

# Для локального запуска зависимости доступны через localhost
export POSTGRES_HOST=localhost
export S3_ENDPOINT_URL=http://localhost:8333

# Для users обязателен URL_SIGNING_SECRET: заполните его в .env до source.
# Например, случайное значение можно получить через openssl rand -hex 32.
uvicorn users.app.main:app --reload --reload-dir users/app
```

Проверка: `http://127.0.0.1:8000/health` -> `200 {"status": "ok"}` (при недоступности зависимостей сервиса — БД, Redis, RabbitMQ или SeaweedFS по HLD §5.5 — возвращается `503` с кодом `service_unavailable`).
Интерактивная документация OpenAPI (Swagger): `http://127.0.0.1:8000/docs`.
При запуске с `--port 8001` Swagger будет на `http://127.0.0.1:8001/docs`.
Swagger встроен в FastAPI и не требует отдельного контейнера. В
`docker-compose.test.yml` порт сервиса `users` не опубликован на хост; для прямого
доступа к его Swagger в Docker добавьте в `docker-compose.local.yml`:

```yaml
services:
  users:
    ports:
      - "127.0.0.1:8001:8000"
```

Если локальный файл уже существует, добавьте `users` в имеющийся раздел `services`.
Затем выполните `make svc s=users`; Swagger будет доступен на
[http://localhost:8001/docs](http://localhost:8001/docs).

Особенности запуска `users`:

- Перед обращением к API примените миграции из шага 2. Bucket для аватаров
  создаётся автоматически при `make up` / `make up-full` контейнером `s3-init`.
- Локальный `uvicorn` автоматически `.env` не читает. `DATABASE_URL`, если задан,
  имеет приоритет над `POSTGRES_*`; при нестандартном порте задайте `POSTGRES_PORT`.
- `URL_SIGNING_SECRET` обязателен при запуске вне Compose и должен совпадать
  у сервисов пользователей, чатов и сообщений. Только тестовый Compose использует
  fallback `kokogram-test-signing-secret`, если переменная не заполнена.
- Если S3 требует авторизацию, задайте вместе `S3_ACCESS_KEY` и `S3_SECRET_KEY`.
  Без них сервис отправляет неподписанные запросы в локальную SeaweedFS.
- В Windows рекомендуется запуск через Docker: асинхронный psycopg несовместим
  с ProactorEventLoop. Для ручного запуска требуется SelectorEventLoop.
- В Swagger получите токен через `/auth/login` (логин — email или телефон),
  затем вставьте токен в **Authorize** без префикса `Bearer`.
- В `avatar_url` используется внешний префикс `/api/v1`. При обращении напрямую
  к сервису удалите этот префикс, сохранив параметры `expires` и `sig`.

В `users` реализованы регистрация, вход и выход, проверка сессий, профиль,
точный поиск, пакетная выдача профилей, аватары, контакты и блокировки.
Локальный API сервиса использует префиксы `/auth`, `/users`, `/contacts`,
`/blocks` и `/internal`; внешний префикс `/api/v1` относится к Gateway.

## Процесс разработки

### Git-модель: GitHub Flow

- `main` всегда в рабочем состоянии, прямые коммиты в неё запрещены.
- Каждая задача делается в отдельной ветке от `main`.
- Именование веток: `<тип>/<кратко-через-дефис>`, где тип из: `feat`, `fix`, `docs`, `infra`, `test`. Пример: `feat/auth-register`.
- Изменения попадают в `main` только через pull request.
- Название PR совпадает с названием ветки, из которой он открывается. Пример: ветка `feat/auth-register` -> PR `feat/auth-register`.
- При открытии PR обязательно заполняются Assignees (авторы), Reviewers (минимум один другой участник), Labels (как у тикета) и Project (Kokogram).
- Каждый PR одобряет минимум один другой участник команды (собственно, Reviewers).
- В описании PR указываются требования FS, разделы HLD и `Closes #N`.
- Коммиты: `<тип>: <описание>`, например `feat: add email validation`.

### Проверка качества кода и CI

В репозитории настроен CI (GitHub Actions), запускаемый на каждый push и pull request в ветку `main`.
CI проверяет стиль кода, форматирование и архитектурные запреты на прямые системные вызовы (HLD §5.3) с помощью Ruff.

Команды для локального запуска перед созданием PR:

```bash
# Проверка стиля и запрещенных API
ruff check .

# Проверка форматирования
ruff format --check .

# Автоматическое форматирование кода
ruff format .
```

### Доска задач

GitHub Projects, статусы: Todo -> In progress -> Done. Каждая карточка ссылается на конкретные пункты FS и разделы HLD. Исполнитель назначается при создании тикета.

### Definition of Done

Карточка переводится в «Done», когда:

- [x] код влит в `main` через pull request с одобрением;
- [x] проверки CI (линтер и форматирование Ruff) успешно пройдены;
- [x] реализованы все требования FS, указанные в карточке;
- [x] проект собирается, приложение запускается;
- [x] изменения не ломают ранее реализованную функциональность.
