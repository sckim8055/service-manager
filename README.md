# service-manager

F:\works 의 개발 서비스를 한 화면에서 시작·종료·포트 관리한다. 외부 패키지 없음(F:\works 의 Node 26 사용).

## 실행

`start.bat` 더블클릭 → 브라우저에서 http://127.0.0.1:9000

- 관리 서버 창을 닫아도 **이미 띄운 서비스는 계속 실행**된다. 다시 열면 run\state.json 으로 이어서 관리한다.
- 관리 서버는 127.0.0.1 에만 열린다. **Cloudflare 터널에 9000 을 연결하지 말 것** (밖에서 서비스를 켜고 끌 수 있게 된다).

## 포트 규칙

- 포트 배정의 기준은 `services.json` 하나. 같은 포트를 두 서비스에 배정하면 저장이 거부된다.
- 시작 전에 포트를 검사한다. 관리 화면 밖에서 뜬 프로세스가 포트를 잡고 있으면 "포트 충돌"로 표시하고, 그 프로세스(이름·PID)를 보여주며 종료 버튼을 띄운다.
- 실행 중에는 포트를 바꿀 수 없다(먼저 종료).
- 포트는 명령줄·환경변수로 주입한다. 프로젝트 코드의 기본 포트(8080, 3000 등)는 건드리지 않았다.

## 서비스 사이의 포트 연결

| 쓰는 쪽 | 주입 값 | 코드에서 읽는 곳 |
|---|---|---|
| sool (술쇼핑몰 프론트) | `API_BASE=http://127.0.0.1:{port:soolb}` | web/next.config.mjs (브라우저 /api 프록시), web/lib/server.ts (서버 렌더링) |
| soolb (술쇼핑몰 백엔드) | `SERVER_PORT={port}`, `SERVER_ADDRESS=127.0.0.1` | Spring Boot 가 application.properties 의 server.port 보다 우선 |
| stck (재고관리) | `DATABASE_URL=...@127.0.0.1:{port:stck-db}/stockmgmt` (비밀번호는 stockmgmt_data\secrets\db-app.txt 에서 읽음) | 프로세스 환경변수가 .env.local 보다 우선 |
| stck-db | `pg_ctl -o "-p {port}"` | postgresql.conf 의 port 보다 우선 |
| rcpts (Docker) | `WEB_PORT={port}` | docker-compose.yml 포트 매핑 (.env 값보다 우선) |
| sca-signal | `--port {port:sca-monitor}` | signal_generator.py 인자 |

백엔드 포트를 바꾸면 화면에 "이 포트를 쓰는 서비스"가 표시되고, 실행 중인 쪽에는 "재시작 필요"가 뜬다.

## 서비스 추가

화면의 "서비스 추가". 템플릿:

- `{port}` 이 서비스 포트, `{port:id}` 다른 서비스 포트
- `{WORKS}` `{NODE}` `{PY314}` `{JAVA_HOME}` `{GRADLE}` `{PGBIN}` `{PY_RCPT}` `{DOMAIN}` — services.json 의 vars
- `{file:경로}` 파일 내용 (비밀번호). 화면과 로그에는 나오지 않는다
- 환경변수 `PATH+=...` 는 기존 PATH 앞에 덧붙인다

종류: `process`(계속 실행, PID 트리로 종료) / `command`(docker, pg_ctl 처럼 시작·종료 명령이 따로 있음)

## 파일

- services.json — 서비스 목록 (저장할 때마다 services.json.bak 남김)
- logs\<id>.log — 서비스 출력 (직전 실행은 .log.prev)
- run\state.json — 띄운 프로세스 PID

## 로그인할 때 자동 시작

- `autostart-on.bat` 을 한 번 더블클릭하면 Windows 에 로그인할 때마다 관리 서버(9000)가 창 없이 뜬다 (시작프로그램 폴더에 `ServiceManager.vbs` 를 넣는다, 관리자 권한 불필요).
- 끄기: `autostart-off.bat`. 출력은 `logs\_autostart.log`.
- 관리 서버만 뜬다. 각 서비스는 화면에서 켠다. F: 드라이브가 늦게 붙으면 최대 2분 기다린다.
