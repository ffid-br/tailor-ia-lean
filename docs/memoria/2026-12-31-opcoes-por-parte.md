# Cada parte do plugin liga e desliga pelo `userConfig`

**Contexto:** o plugin é managed na FFID e não dá para desligar por pessoa; quem quer decidir o paralelismo ficava preso à trava.

**Causa / decisão:** 19 opções no `userConfig` do `plugin.json`, todas ligadas por padrão. `LEAN_MAX_AGENTES` segue com prioridade.
- Hook de comando recebe `CLAUDE_PLUGIN_OPTION_<CHAVE>` com o texto `false`. Opção não configurada não chega (o default do manifesto não é exportado): sem valor = ligada. Medido no Claude Code 2.1.358.
- Não existe evento para tirar skill da lista do modelo. `skill.prompt` responde que está desligada e `command.describe` esconde do menu.

**Toca:** `.claude-plugin/plugin.json`, `hooks/painel.tsx`, `scripts/lean-rules`, `tests/opcoes.test.ts`, `tests/lean-rules.sh`
