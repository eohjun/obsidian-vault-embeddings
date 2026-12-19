# 한국어 노트 검색 소규모 비교

Node.js 22에서 별도 설치 없이 실행한다. 기본 과제는 [합성 노트](./sample.mjs) 10개에서 정답 노트를 찾는다. 별도 [긴 문서 시험](./LONG.md)은 합성 일지 한 편에서 근거 문단을 찾는다. 플러그인, 볼트, 기존 색인과 설정을 읽거나 쓰지 않는다. 질문과 노트 본문만 임베딩한다. 제목·정답·오답 표시는 평가용이다.

## 코디네이터용 실행 순서

저장소 루트에서 시작한다. 실전송은 Opus 검토 후 코디네이터만 실행한다. 아래 첫 블록은 키가 필요 없는 오프라인 명령이다. 공용 저부하 래퍼가 지정된 환경에서는 각 node 명령 앞에 해당 래퍼를 한 번만 붙인다.

```sh
cd experiments/korean-search
node --test --test-concurrency=1 offline.test.mjs
model=gemini-embedding-001
node run.mjs --model "$model" --pilot
node run.mjs --model "$model"
node run.mjs --compare
```

모델은 한 번에 하나만 지정한다. Google은 `GEMINI_API_KEY`, Voyage는 `VOYAGE_API_KEY`를 실행 환경에서만 읽는다. 키를 파일이나 명령행 인수에 넣지 않는다. `--send`와 `--limit 1..20`을 함께 지정해야 전송한다. `--limit`은 이번 실행에서 새로 요청할 수 있는 최대 건수다. 이미 저장된 항목은 제외한다.

| 모델 | 기본 차원 | 파일럿 입력 바이트 | 전체 입력 바이트 | 최대 단일 입력 바이트 |
|---|---:|---:|---:|---:|
| gemini-embedding-001 | 3072 | 2021 | 9828 | 1922 |
| gemini-embedding-2 | 3072 | 2070 | 10264 | 1942 |
| voyage-4-large | 1024 | 2021 | 9828 | 1922 |

빈 캐시에서 모델당 파일럿 2건, 파일럿을 포함한 전체 20건이다. 세 모델 모두 처음부터 끝까지 한 번씩 성공하면 60건이다. 모델별로 따로 실행한다. 바이트는 클라이언트가 보내는 텍스트의 UTF-8 크기다. HTTP 헤더, JSON 포장, 공급자가 추가하는 내부 프롬프트는 제외한다. 바이트를 토큰이나 과금액으로 환산하지 않는다.

검토 후 첫 유료 단계는 질문 Q1과 긴 원문 N02를 한 번씩 요청한다. 파일럿만으로 검색 점수는 내지 않는다.

```sh
node run.mjs --model "$model" --pilot --limit 2 --send
node run.mjs --model "$model" --pilot
```

두 번째 명령에서 `pilotUsage`의 Q1·N02, `planned.requests` 0, 미해결 요청 유무를 확인한다. 벡터 길이·유한값·영벡터 여부를 저장 전에 검사한다. 토큰 수가 없으면 비교 한계를 먼저 확인한다. 전체 계획에서 `remaining.requests`가 18인 경우 다음과 같이 이어 간다.

```sh
node run.mjs --model "$model" --limit 18
node run.mjs --model "$model" --limit 18 --send
node run.mjs --compare
```

다른 모델도 `model` 변수만 명시적으로 바꿔 같은 절차로 진행한다. `--compare`는 캐시만 읽어 한 개의 JSON을 출력한다. 필요하면 `node run.mjs --compare > .runs/comparison.json`으로 저장한다. 입력이 빠진 모델은 `missing` 목록만 표시한다. 같은 파일럿을 반복해도 나머지 입력으로 넘어가지 않는다.

## 중단과 재사용

- 요청은 한 번에 하나다. Ctrl+C 한 번이면 진행 중 요청의 저장까지 기다리고 종료한다. 요청별 제한 시간은 30초다. 오류·타임아웃·잘못된 응답에서 다음 호출 없이 중단한다. 재시도와 모델 대체는 자동으로 수행하지 않는다.
- `.runs/<모델>/`은 Git에서 제외된다. URL과 요청 본문의 해시별로 벡터·토큰 수·시작 시각을 저장한다. 합성 입력이나 전송 형식이 달라지면 바뀐 요청만 새로 필요하다. 한 모델을 여러 프로세스에서 동시에 실행하지 않는다.
- 전송 전에 `.pending`을 만들고 응답 검증 후 결과 파일로 바꾼다. 미해결 건이 있으면 이후 같은 모델 전송은 중단된다. 먼저 오프라인 계획의 `unresolved` 경로와 공급자 처리 내역을 확인한다. 이미 과금됐을 수 있다. 실행 중인 프로세스가 없고 재전송이 허용된 경우에만 해당 표시 파일 하나를 별도 위치로 옮겨 보존한 뒤 계획을 다시 확인한다. 성공한 캐시 파일은 그대로 둔다.
- `currentRun`은 이번에 저장한 결과만 집계한다. 오류로 끝난 요청의 과금 여부는 알 수 없다. 캐시나 결과에는 키와 응답 원문을 저장하지 않는다.

## 비교 기준

10개 후보와 동일한 질문 4개를 사용한다. 질문마다 정답 노트 하나와 의미가 가까운 오답 후보가 있다. Q1·Q2의 핵심 근거는 각각 N02·N08의 마지막 문단에만 있다. Q3·Q4는 짧은 정답을 사용하는 대조군이다.

- `whole`은 원문 10개, `split`은 짧은 원문 8개와 긴 원문을 빈 줄 기준으로 분할한 6개 문단을 검색한다. 문단은 겹치지 않는다. 질문 4개와 짧은 원문을 조건 간 재사용하므로 고유 요청은 20개다.
- 코사인 유사도 기준으로 노트마다 최고점 한 건만 남긴 뒤 상위 5개를 고른다. 동점은 노트 ID 순이다. `rows`에는 질문별 정답 순위, 1위, 상위 5개 노트 ID와 정답의 최고점 문단이 나온다. `N02.3`은 세 번째 문단이다.
- `hitAt5`는 정답의 상위 5개 포함률, `top1`은 1위 정답률, `mrr`은 10개 전체 순위 역수의 평균이다. 6위 이하도 MRR에 반영한다. 무작위 순위의 기대 hit@5는 0.5다. 질문 하나가 비율을 25%p 바꾸므로 질문별 오답과 실제로 마지막 문단이 선택됐는지도 함께 본다.
- `documents`는 조건별 문서 사용량, `total`은 같은 질문 4개를 포함한 조건별 사용량이다. 두 조건을 합산하면 공통 입력이 중복된다. `unique`가 두 조건의 고유 입력 사용량이다. 공급자가 사용량을 생략하면 해당 합계는 `null`, 누락 건수는 `missing`이다.
- 이 표본은 긴 문서 안에서 주제가 희석되는 효과를 살펴본다. 모델 입력 한계 초과, 실제 볼트 성능, 통계적 우열은 판정하지 않는다.

## 공식 요청 규약

- [Google 검색 태스크와 REST 예시](https://ai.google.dev/gemini-api/docs/embeddings) 및 [응답 사용량](https://ai.google.dev/api/embeddings)을 따른다. `v1beta/models/{model}:embedContent`에 입력 하나와 `x-goog-api-key`를 보낸다. 001은 `taskType`에 `RETRIEVAL_QUERY` 또는 `RETRIEVAL_DOCUMENT`를 넣는다. 2는 역할 필드 없이 질문에 `task: search result | query: `, 문서에 `title: none | text: `를 붙인다. 응답에서 `embedding.values`와 `usageMetadata.promptTokenCount`를 읽는다.
- [Voyage REST 규격](https://docs.voyageai.com/reference/embeddings-api)과 [검색 가이드](https://docs.voyageai.com/docs/embeddings)에 맞춰 `/v1/embeddings`에 Bearer 인증, 단일 입력 배열, `input_type`의 `query` 또는 `document`, `truncation: false`를 사용한다. 응답의 모델명, 배열 길이, 인덱스 0을 확인하고 `usage.total_tokens`를 읽는다.
