# Qwen4 35B 로컬 세팅 (2026-12-25 기준)

이 프로젝트에서 평소 쓰는 모델. 확장 설정에는 서버 주소 `http://127.0.0.1:8089`, 모델 `qwen4-35b-local`을 넣는다(iPhone에서는 주소를 이 맥의 LAN IP로).

이 맥에서는 `~/llama-qwen4/start.sh`가 아래 설정 그대로 켜 준다.

## 환경

- **컴퓨터**: M1 Max, 메모리 32GB (GPU 한도 `iogpu.wired_limit_mb=28672`)
- **실행기**: llama.cpp 공식 빌드 `b13683` (`d5805a310`)

## 모델 파일

| 역할 | 파일 | 크기 |
|---|---|---|
| 본체 | [unsloth/Qwen4-35B-A3B-GGUF](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF) `UD-IQ4_XS` 1/2 | 20.5GB |
| n-gram 표 (SSD에서 읽음) | 같은 저장소 `UD-IQ4_XS` 2/2 | 11.5GB |
| 이미지 입력 | 같은 저장소 `mmproj-BF16.gguf` | 0.9GB |
| 한국어 보정 LoRA | [LPFchan Multilingual-Fix-LoRA](https://huggingface.co/LPFchan/Qwen4-35B-A3B-Multilingual-Fix-LoRA) v3.2, 강도 1.0 | 18.5MB |

## 실행 명령

```bash
llama-server \
  -m Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf \
  --mmproj mmproj-BF16.gguf \
  --lora qwen4-35b-a3b-multilingual-fix.gguf \
  --load-mode mmap --lazy-mode on \
  -ot per_layer_token_embd=CPU \
  --cache-ram 0 --ctx-checkpoints 2 \
  -c 32768 -np 1 \
  --alias qwen4-35b-local --host 0.0.0.0 --port 8089
```

| 옵션 | 뜻 |
|---|---|
| `--load-mode mmap --lazy-mode on -ot …=CPU` | n-gram 표를 메모리에 올리지 않고 SSD에서 읽기 |
| `--cache-ram 0` | 지난 질문 저장 끄기 (기본값에서는 스왑이 7 → 22GB로 늘었음) |
| `--ctx-checkpoints 2` | 대화 중간 저장 지점을 2개로 제한 |
| `-c 32768 -np 1` | 문맥 32K, 한 번에 요청 하나. 확장의 `maxConcurrentRequests`도 1로 둔다 |
| `--host 0.0.0.0` | 다른 기기(iPhone)에서도 접속. **API 키가 없으므로 같은 공유기의 누구나 쓸 수 있다** |

## 샘플링

| 값 | 서버 기본값 | 번역할 때 권장 (요청에 직접 넣기) | 확장이 지금 보내는 값 |
|---|---|---|---|
| temperature | 1.0 | **0.7** | 번역·질문 0.3, 전처리·문서 분석 0 |
| top_p | 0.95 | **0.8** | 안 보냄 → 0.95 |
| top_k | 20 | 20 | 안 보냄 → 20 |
| min_p | 0.05 | **0** | 안 보냄 → 0.05 |
| presence_penalty | 0 | 0 | 안 보냄 → 0 |
| repeat_penalty | 1.0 | 1.0 | 안 보냄 → 1.0 |
| reasoning_effort | — | **`none`** | 설정값 (기본 `none`) |

- **확장은 아직 권장값을 쓰지 않는다.** 권장값과 확장의 현재 값(0.3)을 직접 비교한 적도 없다
- 서버 기본값은 따로 지정하지 않은 값이다. 이미지 토큰 상한(2,116)도 기본값 그대로다
- 공식 권장값인 `--min-p 0`을 서버 전체에 넣으면 판단 19/22, 찾기 19/24로 더 낮았다. 그래서 서버가 아니라 번역 요청에만 넣는다

## 측정 결과

| | LoRA 없음 | LoRA 있음 |
|---|---|---|
| 한국어 답 26개 중 한자 섞임 | 12개 | **0개** |
| 화면 판단 22문제 | 21 | 22 |
| 좌표 찾기 24문제 | 21 | 21 |

- **속도**: 쓰기 약 42 tok/s, 읽기 약 200~280 tok/s
- **메모리**: 약 21GB. 이 맥에서는 다른 모델이나 iOS 시뮬레이터와 같이 쓰기 어렵다
- **번역 권장값**: 영어가 낀 번역이 14개 중 3개 → 1개로 줄었다. 긴 설명 글에서는 12개 중 1개에 한자가 섞였다
- **한계**: 문제 수가 적고, 판단과 찾기는 설정마다 한 번씩만 쟀다
