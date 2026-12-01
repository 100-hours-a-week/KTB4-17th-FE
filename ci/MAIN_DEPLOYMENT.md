# main 검증과 운영 배포

진입점은 `.github/workflows/frontend-ci.yml` 하나다. 별도 CD와 dev 배포 워크플로는 사용하지 않는다.

| 실행 조건 | 동작 |
| --- | --- |
| main 대상 PR | 기존 Biome·HTML·CSS 검사, 전체 단위 테스트, 빌드 |
| main push, 운영 게이트 꺼짐 | 검증만 수행 |
| main push, 운영 게이트 켜짐 | 검증 성공 후 같은 실행의 dist를 운영 배포 |
| main에서 수동 `verify` | 검증 후 AWS 계정·S3·CloudFront 읽기 확인. 운영 게이트와 관계없이 S3 쓰기·무효화 없음 |
| main에서 수동 `deploy`, 운영 게이트 켜짐 | 검증 성공 후 같은 실행의 dist를 운영 배포 |
| 다른 브랜치에서 수동 실행 | 검증만 수행 |

운영 게이트는 저장소 변수 `STAR23_PRODUCTION_READY=true`다. 꺼진 상태에서는 수동 `deploy`도 배포를 건너뛴다. CodeQL은 기존대로 병렬 실행하며 실패가 배포를 차단하지 않는다. 필수 검사 이름 `Feature CI`도 유지한다.

운영 배포 job만 `id-token: write`를 갖고 `STAR23_PROD_AWS_ROLE_ARN` secret의 OIDC 역할을 사용한다. GitHub environment를 지정하지 않아 `main` 브랜치 subject를 유지한다.

- 계정: `549303709378`, 리전: `ap-northeast-2`
- S3: `star23-frontend-549303709378-ap-northeast-2`
- CloudFront: `E1G7BV5WYTMY9F`
- 빌드 환경: `VITE_DEMO_MODE=true`, secret `VITE_SENTRY_DSN`

빌드는 검증 job에서 한 번만 수행한다. MediaPipe 모델·WASM을 포함한 `dist/` 전체를 3일간 보관하고, 배포 job은 업로드 job이 반환한 아티팩트 ID로 같은 실행의 결과를 받는다. 배포 job에서 다시 빌드하지 않는다.

S3에는 `index.html`을 제외한 파일을 먼저 올리고, 마지막에 `Cache-Control: no-cache`로 `index.html`을 게시한다. 이전 assets를 삭제하지 않아 열린 브라우저 세션을 보존한다. 이어 CloudFront `/*` 무효화를 요청하고 완료까지 기다린다. 같은 브랜치의 전체 실행과 운영 배포 job은 각각 직렬화하며 진행 중인 배포를 새 push로 취소하지 않는다.

로컬 `actionlint`는 워크플로와 셸 구문을 확인한다. 실제 OIDC·IAM 권한·S3 게시·CloudFront 무효화는 승인된 main 실행에서 최종 확인한다. 빌드 전처리는 `storage.googleapis.com`에서 체크섬이 고정된 MediaPipe 모델을 내려받으므로 해당 다운로드가 가능해야 한다.


## 배포 순서와 최신 소스 확인

운영 배포는 저장소별 concurrency 그룹에서 한 번에 하나씩 진행하며 `queue: max`로 대기 중 실행을 보존합니다. 실행이 잠금을 얻은 뒤 GitHub API로 현재 main SHA를 조회하고, 검증한 SHA와 다르면 배포를 중단합니다. 조회 실패도 배포 차단으로 처리합니다. BE·AI는 이미지 게시와 SSM 요청 직전에도 확인하며 FE는 단일 숫자 artifact ID를 확인하고 S3 게시 직전에 main을 다시 확인합니다. verify 모드는 기존 이미지와 AWS 대상에 대한 읽기 전용 검증을 유지합니다.

운영 게이트 활성화 전에는 세 PR의 필수 승인과 main 병합을 완료하고, OIDC 신뢰를 이 통합 워크플로의 main 경로로 제한해야 합니다. 폐기한 CD 워크플로의 과거 실행도 운영 역할을 사용할 수 없어야 합니다. 게이트 활성화 후에는 main 변경 시 테스트·빌드가 성공한 최신 SHA만 새 운영계정 549303709378에 자동 배포합니다.
