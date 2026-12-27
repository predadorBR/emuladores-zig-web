# vendor/atrac — decodificadores ATRAC3 / ATRAC3+ (sceAtrac do PSP)

Música (ATRAC3) e vozes (ATRAC3+) do PSP, ligados em
`src/systems/psp/atrac.zig` + `hle.zig` (`sceAtracDecodeData`).

## Origem e licença

Extração standalone dos decodificadores ATRAC3/ATRAC3+ do
**FFmpeg**, via `ext/at3_standalone` do **PPSSPP**
(https://github.com/hrydgard/ppsspp, commit
`29f0a23d470b160606fe0c25f0f663baa3b8d226`, baixado em
2026-12-27 com autorização explícita do dono do projeto).

Licença do conjunto: **LGPL-2.1-or-later** (texto completo em
`LICENSE-LGPL-2.1.txt`). Autores nos headers de cada arquivo:
Maxim Poliakovski, Benjamin Larsson, Fabrice Bellard,
Michael Niedermayer, Loren Merritt (fft.c em parte baseado em
libdjbfft, de D. J. Bernstein). Correções específicas de PSP do
PPSSPP estão nos arquivos (polaridade do ATRAC3, marcador
joint-stereo `-0x183`).

Arquivos LGPL copiados sem alteração de algoritmo (8 fontes +
9 headers):

- Fontes: `atrac.c`, `atrac3.c`, `atrac3plus.c`,
  `atrac3plusdec.c`, `atrac3plusdsp.c`, `get_bits.c`, `fft.c`,
  `mem.c` (upstream `.cpp`, ver modificações abaixo).
- Headers: `atrac.h`, `atrac3data.h`, `atrac3plus.h`,
  `atrac3plus_data.h`, `fft.h`, `float_dsp.h`, `get_bits.h`,
  `intreadwrite.h`, `mem.h`.

NÃO copiados do upstream: `compat.h`, `compat.cpp` e
`at3_decoders.h` (sem header de licença no at3_standalone; o
PPSSPP em si é GPL-2.0-or-later) e `aac_defines.h` (não usado).
A glue foi reescrita por nós:

- `compat.h` — macros/tipos que os arquivos LGPL esperam
  (FFMIN/FFMAX/FFSWAP, DECLARE_ALIGNED, AVERROR, av_log,
  byte-swap, `atrac_call_once`).
- `at3_decoders.h` — declaração da API (`atrac3_alloc` etc.).
- `glue.c` — `av_log` no-op + alocação alinhada a 32 bytes.
- `ppsspp_config.h` — detecção SSE2/NEON pelos macros do
  compilador (wasm32 cai no caminho escalar).
- `Common/MemoryUtil.h` — declaração da alocação alinhada que
  o `mem.c` inclui.
- `shim-wasm/*.h` — headers mínimos de libc p/ a web.

## Modificações nos arquivos LGPL (2026-12-27)

Conversão mecânica C++ → C, p/ compilar em
wasm32-freestanding sem libc++ (nota em cada arquivo alterado):

- `nullptr` → `NULL`; `#include <mutex>` removido;
  `std::call_once` → `atrac_call_once`/`atrac_call_once_arg`
  do nosso `compat.h`.
- Lambdas (janela seno e reverses SIMD SSE2/NEON do IPQF) →
  funções `static inline`.
- `struct ATRAC3PContext` → `typedef struct`.
- `inline` → `static inline` em `float_dsp.h`.

Nenhuma mudança de algoritmo/tabela. SHA256 dos arquivos
upstream originais está registrado em `docs/PSP-CORE.md`.

## Como compila em cada plataforma

- **Windows/Linux (build.zig)**: fontes C no módulo `psp`
  (`linkAtrac`), libc do sistema, `-std=gnu11 -fno-fast-math`.
  SSE2 é baseline x86_64; NEON em aarch64.
- **Web (web/build-wasm.sh)**: mesmas fontes em
  wasm32-freestanding, headers em `shim-wasm/`, implementação
  de malloc/memcpy/qsort/matemática em
  `src/frontend/atrac_wasm_shim.zig`. IPQF escalar.
- **Android**: PSP não entra no APK hoje (declarado); quando
  entrar, as fontes C compilam com a libc do NDK pelo mesmo
  caminho do build.zig.

## Obrigações ao distribuir

Binário com este código linkado estaticamente: incluir o texto
LGPL-2.1 e os copyrights (pacotes Windows/web levam
`LICENCAS/ATRAC-LGPL-2.1.txt` + este README), disponibilizar a
fonte correspondente das partes LGPL (este diretório) e
permitir relink com versão modificada (fonte do projeto
aberta). Sem `--enable-gpl`/`--enable-nonfree`: nada de GPL
entrou por esta via.
