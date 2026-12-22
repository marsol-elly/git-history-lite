# Git History Lite

원격 git 저장소 주소(SSH/HTTP)만 넣으면 소스트리처럼 커밋 히스토리를 보여주는 웹앱입니다.
DB를 쓰지 않고 상태도 저장하지 않으며, 소스 전체를 받지 않습니다.

## 실행

```bash
npm start          # http://127.0.0.1:3000
```

Node 18+ 와 시스템 `git` (2.25+) 만 있으면 됩니다. 설치할 npm 의존성은 없습니다.

| 환경 변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | 3000 | 포트 |
| `HOST` | 127.0.0.1 | 바인드 주소 (외부에 열 때는 아래 보안 참고) |
| `IDLE_MINUTES` | 30 | 이 시간 동안 안 쓰인 임시 캐시 삭제 |
| `CLONE_TIMEOUT_MINUTES` | 10 | clone/fetch/push 시간 제한 |
| `GIT_SSH_COMMAND` | `ssh -o BatchMode=yes …` | SSH 키 지정 등 |

`http://127.0.0.1:3000/?url=<저장소주소>` 처럼 링크로 바로 열 수도 있습니다.

### GitHub Codespaces 에서 실행

GitHub 저장소 페이지에서 **Code → Codespaces → Create codespace on main** 을 누릅니다.
컨테이너가 준비되면 서버가 자동으로 시작되고(`npm start`), 3000번 포트가 브라우저로 열립니다.
브라우저가 열리지 않으면 **Ports** 탭의 3000번 주소를 누르세요.

- 2코어 머신이면 충분합니다. 무료 계정은 월 120 코어시간(2코어 기준 약 60시간)을 씁니다.
- 다 쓰면 Codespace를 Stop 하세요. 안 쓰는 Codespace는 삭제해야 저장공간이 차감되지 않습니다.
- 포트 공개 범위는 기본값인 **Private**(본인만 접속)으로 두세요. Public 으로 바꾸면 누구나 이 서버로 clone/push 를 실행할 수 있습니다.
- Codespace 안에는 내 SSH 키가 없습니다. 비공개 저장소는 `https://user:TOKEN@host/repo.git` 형식으로 여세요.
  GitHub 저장소라면 Codespace 의 기본 GitHub 인증이 적용될 수 있습니다.

## 소스를 받지 않는 방식

git 프로토콜은 커밋 객체를 받지 않고는 히스토리를 줄 수 없습니다. 그래서 필요한 최소한만 받습니다.

- `git clone --bare --filter=blob:none` (partial clone): **커밋과 트리만** 받고 파일 내용(blob)은 받지 않습니다.
  예) expressjs/express: 커밋 6,400개를 받는 데 약 2초, 4MB. blob 11,900개는 받지 않음.
- diff를 열 때만 그 파일의 이전/이후 blob 2개를 원격에서 가져옵니다.
- 받은 데이터는 OS 임시 폴더(`%TEMP%/git-history-lite/<id>`)에만 둡니다.
  유휴 시간이 지나면, 그리고 서버를 시작하거나 종료할 때 삭제합니다. 캐시가 지워진 뒤 요청이 오면 화면이 자동으로 다시 엽니다.

## 기능

- 전체 브랜치 그래프(lane), 브랜치/태그 배지, 무한 스크롤, ↑↓/PgUp/PgDn 이동
- 사이드바: 브랜치·태그 목록, 클릭하면 해당 ref의 히스토리만 표시. 왼쪽 상단 아이콘으로 접기/펴기
- 레이아웃 조절: 사이드바 너비, 히스토리 열(그래프/날짜/작성자/커밋) 너비, 목록↔상세 높이,
  파일 목록↔diff 너비, 커밋 정보↔파일 목록 높이, 콘솔 높이를 드래그로 조절. 더블클릭하면 기본값으로 돌아갑니다.
  크기는 브라우저 localStorage에만 저장합니다.
- 커밋 상세: 메시지, 부모(클릭 이동), 변경 파일 목록, 파일별 diff (머지 커밋은 비교할 부모 선택)
- **우클릭 메뉴 / 툴바 (원격에 바로 push)**
  - 커밋에 브랜치 생성, 태그 생성(lightweight)
  - 브랜치를 선택 커밋으로 fast-forward (force push 없음)
  - 브랜치/태그 원격 삭제 (기본 HEAD 브랜치는 삭제 불가)
  - Fetch
- **명령어 콘솔** (`Ctrl+\``): 읽기 전용 git 명령을 실행합니다.
  `log, show, diff, ls-tree, rev-parse, rev-list, shortlog, describe, merge-base, cat-file, blame, branch(조회), tag(조회), count-objects, fetch`
  예) `log --oneline -n 20 main`, `diff --stat v1.0 main`, `blame -L 1,20 HEAD -- README.md`

## 인증

- **SSH**: 서버를 실행한 계정의 SSH 키/agent를 사용합니다. 처음 보는 호스트 키는 자동으로 수락합니다(`accept-new`).
- **HTTPS**: 서버 계정의 credential helper를 사용하거나, URL에 토큰을 넣습니다(`https://user:TOKEN@host/repo.git`).
  응답과 에러 메시지에서는 토큰을 가립니다. 토큰이 들어간 URL은 주소창(`?url=`)에 남기지 않습니다.
- 프롬프트가 필요하면 기다리지 않고 바로 실패합니다.

## 보안 메모

- 이 서버는 **서버 계정의 git 자격 증명으로** 원격에 push 할 수 있습니다. 기본값은 `127.0.0.1` 바인드이며, 외부에 공개하려면 앞단에 인증을 두세요.
- URL은 `https/ssh/git/scp형식`만 허용합니다(`file://`, `ext::`, `-` 로 시작하는 인자 차단).
- 콘솔은 하위 명령과 옵션을 화이트리스트로 제한합니다. `--` 앞의 위치 인자는 실제 리비전인지 검사하고, `diff`는 리비전 2개를 요구합니다. bare 저장소에서 `git diff`가 `--no-index`로 빠져 서버 파일을 읽는 것을 막기 위해서입니다.
