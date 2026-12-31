#!/usr/bin/env bash
# Opções do /config no hook de abertura. Roda em repo temporário, com HOME falso.
set -euo pipefail
R="$(cd "$(dirname "$0")/.." && pwd)/scripts/lean-rules"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
export HOME="$t" CLAUDE_PROJECT_DIR="$t/r"; unset PLUGIN_ROOT
mkdir -p "$t/r/docs/memoria"; cd "$t/r"; git init -q .
echo '# Registro um' > docs/memoria/a.md; echo 'parei aqui' > .git/tailor-handoff.md
O=CLAUDE_PLUGIN_OPTION_
falha() { echo "lean-rules: $1" >&2; exit 1; }
off=$(env ${O}REGRAS_ECONOMIA=false ${O}REGRAS_RACIOCINIO=false ${O}DELEGAR=false ${O}INDICE_MEMORIA=false ${O}HANDOFF=false "$R")
[ -z "$off" ] || falha "tudo desligado ainda imprime: $off"
[ -s .git/tailor-handoff.md ] || falha "handoff desligado consumiu o arquivo"
sem=$(env ${O}AGENTE_BATEDOR=false ${O}SKILL_FECHAR=false ${O}HANDOFF=false "$R")
case "$sem" in *batedor*|*/fechar*) falha "cita agente ou skill desligados";; esac
case "$sem" in *operario*"Registro um"*) ;; *) falha "sumiu o que estava ligado";; esac
nd=$(env ${O}DELEGAR=false ${O}HANDOFF=false "$R")
case "$nd" in *batedor*|*operario*|*revisor*) falha "delegar desligado ainda manda delegar";; esac
tudo=$("$R")
case "$tudo" in *batedor*/fechar*"Registro um"*"parei aqui"*) ;; *) falha "padrão não traz tudo";; esac
echo "lean-rules: ok"
