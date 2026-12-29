# Emuladores Zig — web (netplay Mega Drive 2P + N64 até 4P, 2026-12-28)

Snapshot compilado p/ GitHub Pages (só compilado: sem código
principal, sem jogo, sem BIOS). Netplay lockstep: SNES/NES 2–8P,
N64 até 4P, Mega Drive/PS1/Saturn/NDS/PSP 2P, arcades
Konami/Capcom até 4P, Neo Geo/Galaga/UMK3 2P (NDS/PSP controle
compartilhado do console único, entrada tardia por save state,
guest temporário ≤50 MiB). Web só WebRTC: sala UDP puro
invisível/recusada; Windows cria e entra UDP+WebRTC.
BIOS/firmware nunca viaja (PS1/Saturn BIOS local de cada um;
NDS/PSP HLE sem BIOS). Sem jogo/BIOS neste pacote: biblioteca
sob demanda, Abrir arquivo e arrastar-e-soltar. F9 raster
CPU/GPU, Shift+F9 apresentação, F8 overlay, F10
original/esticado, F11 tela cheia. Codec ATRAC do PSP:
licenças em `licencas/`.
