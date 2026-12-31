import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, ToolCallInput, ToolCallResult } from 'claude-code'

import type { Board, Delegacao, Maquina, Mate, MateStatus, Task, TaskStatus, Totais } from '../types'
export type { Maquina }

// Um arquivo só: o diretório da Anthropic só aceita $ passado a função declarada no mesmo arquivo.
// Primeiro a visão de time (/lean-time), depois o painel de custo (/lean-painel).

// Visão de time (estilo agent teams): líder, colegas por papel do lean, tarefas e log.
// Complementa o /lean-painel, que mostra a árvore e o custo em tokens.

const PANE = 'lean-time'
const LEAD = '#ff9e64' // laranja: líder
const MATE = '#7aa2f7' // azul: colegas
const TASK = '#9ece6a' // verde: tarefas
const REVIEW = '#bb9af7' // roxo: revisão

const EMPTY: Board = { mates: [], tasks: [], log: [], leadBusy: false, leadModel: '', startedAt: 0, peak: 0, leadTokens: 0, tokens: 0, fresh: false }
// Troque a tag quando os campos mudarem: ela recusa o que uma versão antiga gravou.
const board = atom({ plugin: 'tailor-ia-lean', key: 'time' } as const, EMPTY, { shape: 'time-8' })

const USER_ORIGINS = ['composer', 'bridge']
const RUNNING: MateStatus[] = ['pending', 'running']
const isRunning = (m: Mate) => RUNNING.includes(m.status)
/** Guarda o pico de colegas rodando juntos: o "rodando" do momento zera quando todos entregam. */
export const withPeak = (b: Board): Board => ({ ...b, peak: Math.max(b.peak, b.mates.filter(isRunning).length) })
const isStuck = (m: Mate) => m.status === 'waiting' || m.status === 'failed'

/** "claude-sonnet-5-5" → "Sonnet 5.5"; o que não casa volta como veio. */
export const modelLabel = (id: string): string => {
  const m = /(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i.exec(id)
  if (!m) return id || '—'
  const fam = m[1] ?? ''
  return fam.charAt(0).toUpperCase() + fam.slice(1).toLowerCase() + ' ' + (m[2] ?? '') + (m[3] ? '.' + m[3] : '')
}

/** 1234 → "1.2k"; também usado pelo /lean-painel. */
export const k = (n = 0) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n)

const TASK_STATUS: TaskStatus[] = ['pending', 'in_progress', 'completed']
/** Só os status que o painel conhece; o resto (inclusive 'deleted') volta undefined. */
export const taskStatus = (v: unknown): TaskStatus | undefined => (TASK_STATUS.includes(v as TaskStatus) ? (v as TaskStatus) : undefined)

export const bar = (done: number, total: number, width: number): string => {
  const f = total > 0 ? Math.round((Math.min(done, total) / total) * width) : 0
  return '█'.repeat(f) + '░'.repeat(width - f)
}

export type Phase = 'idle' | 'plan' | 'lead' | 'blocked' | 'review'
export const phaseOf = (b: Board): Phase => {
  if (b.mates.some(isStuck)) return 'blocked'
  if (b.mates.some(isRunning)) return 'lead'
  if (!b.leadBusy) return 'idle'
  return b.mates.length > 0 ? 'review' : 'plan'
}

const clock = (at: number, start: number) => {
  const s = Math.max(0, Math.round((at - start) / 1000))
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`
}

// `at` vem de $.clock.now(): Date.now() no módulo do mod não anda (log ficava 00:00:00).
const say = (b: Board, who: string, text: string, at: number): Board => ({
  ...b,
  log: [...b.log, { at, who, text: text.replace(/\s+/g, ' ').slice(0, 90) }].slice(-40),
})

const setStatus = (b: Board, id: string, status: MateStatus): Board => ({
  ...b,
  mates: b.mates.map(m => (m.id === id ? { ...m, status } : m)),
})

const mateName = (b: Board, agentId?: string) => {
  const m = agentId ? b.mates.find(x => x.id === agentId) : undefined
  return m ? m.name : agentId ? 'subagente' : 'líder'
}

/** Sem TaskCreate/TodoWrite na sessão, cada delegação vira uma tarefa: rodando = em andamento, entregue = feita. */
export const tasksOf = (b: Board): Task[] =>
  b.tasks.length
    ? b.tasks
    : b.mates.map(m => ({ id: m.id, subject: m.desc || m.name, owner: m.name, status: isRunning(m) ? 'in_progress' : m.status === 'completed' ? 'completed' : 'pending' }))

const ownedBy = (b: Board, m: Mate): Task[] => b.tasks.filter(t => t.owner && (t.owner === m.name || t.owner === m.id))

/** Opções do /config (userConfig do plugin.json). Tudo ligado até o register ler as da pessoa. */
let opcoes: PluginOptions = {}
const liga = (k: string): boolean => opcoes[k] !== false
/** `tailor-ia-lean:fluxo-dev` → opção `skill_fluxo_dev`; nome de outro plugin → undefined. */
const opcaoDe = (tipo: 'agente' | 'skill', nome: string): string | undefined =>
  nome.startsWith('tailor-ia-lean:') ? `${tipo}_${nome.slice('tailor-ia-lean:'.length).replace(/-/g, '_')}` : undefined
const desligado = (tipo: 'agente' | 'skill', nome: string): boolean => {
  const op = opcaoDe(tipo, nome)
  return op !== undefined && !liga(op)
}

async function footer($: EngineInterface) {
  if (!liga('rodape')) return
  const b = await read($, board)
  if (!b.mates.length && !b.tasks.length) return $.ui.status(undefined)
  const tasks = tasksOf(b)
  const run = b.mates.filter(isRunning).length
  const done = tasks.filter(t => t.status === 'completed').length
  const phase = { idle: 'parado', plan: 'planejando', lead: 'liderando', blocked: 'destravando', review: 'revisando' }[phaseOf(b)]
  const models = [...new Set(b.mates.map(m => (modelLabel(m.model).split(' ')[0] ?? '').toLowerCase()))].join('+') || 'time'
  $.ui.status(`${models} [${run ? 'running' : 'idle'}]  colegas [${run}/${b.mates.length}]  líder [${phase}]  tarefas [${done}/${tasks.length}]  tokens [${k(b.tokens)}]`)
}


let stopPoll: (() => void) | undefined

// Trava de recursos: orquestração com agente demais em paralelo trava a máquina.
// `memLivre`: % de memória livre do sistema (kern.memorystatus_level, o número do memory_pressure).
const MAX_AGENTES = 4 // sem leitura da máquina (fora do macOS)
/** Saída de `sysctl -n vm.loadavg hw.ncpu kern.memorystatus_level hw.memsize vm.swapusage`; vírgula decimal vem de locale pt_BR. */
export const lerMaquina = (out: string): Maquina | undefined => {
  const txt = out.replace(/,/g, '.')
  const [load, , , ncpu, memLivre, bytes] = (txt.match(/[\d.]+/g) ?? []).map(Number)
  const swapGB = Math.round(Number(/used = ([\d.]+)M/.exec(txt)?.[1] ?? 0) / 102.4) / 10
  return load !== undefined && ncpu && memLivre !== undefined && bytes ? { load, ncpu, memLivre, ramGB: Math.round(bytes / 2 ** 30), swapGB } : undefined
}
/** Agentes em paralelo que esta máquina aguenta: metade dos núcleos ou 1 a cada 4 GB de RAM, o menor; entre 2 e 8. */
export const limiteDe = (m?: Maquina): number => (m ? Math.max(2, Math.min(8, Math.floor(m.ncpu / 2), Math.floor(m.ramGB / 4))) : MAX_AGENTES)
// Swap: o macOS não devolve o swap logo que a memória folga, então swap alto sozinho só avisa;
// recusa quando passa de metade da RAM e a memória livre ainda está abaixo de 25%.
export const pressao = (m?: Maquina): 'ok' | 'alta' | 'crítica' =>
  !m ? 'ok'
  : m.memLivre < 10 || m.load > m.ncpu * 2 || (m.swapGB > m.ramGB / 2 && m.memLivre < 25) ? 'crítica'
  : m.memLivre < 20 || m.load > m.ncpu || m.swapGB > m.ramGB / 4 ? 'alta'
  : 'ok'
const COR = { ok: TASK, alta: LEAD, crítica: 'red' } as const
const maquinaTxt = (m: Maquina) => `carga ${m.load.toFixed(1)} em ${m.ncpu} núcleos, memória livre ${m.memLivre}% de ${m.ramGB} GB, swap ${m.swapGB} GB`
/** Parte desta sessão no limite da máquina: outras sessões do Claude Code abertas dividem o mesmo hardware. */
export const cota = (total: number, sessoes: number): number => Math.max(1, Math.round(total / Math.max(1, sessoes)))
/** De onde saiu o limite, para o aviso e o painel: "6 da máquina ÷ 4 sessões do Claude Code". */
export const contaTxt = (total: number, sessoes: number): string =>
  sessoes > 1 ? `${total} da máquina ÷ ${sessoes} sessões do Claude Code` : `${total} da máquina, 1 sessão do Claude Code`
/** Motivo para recusar um agente novo, ou undefined. `max` 0 desliga a trava. `conta`: como o limite foi calculado. */
export const trava = (rodando: number, max: number, m?: Maquina, conta = ''): string | undefined =>
  max <= 0 ? undefined
  : rodando >= max ? `${rodando} agentes já rodando nesta sessão (limite calculado ${max}${conta ? `: ${conta}` : ''}; max_agentes ou trava no /config mudam)`
  : m && pressao(m) === 'crítica' ? `máquina no limite (${maquinaTxt(m)})`
  : undefined

// shortcut: só macOS (sysctl); em Linux/Windows a leitura falha e vale só o limite de agentes. Ler /proc quando houver usuário fora do Mac.
async function medir($: EngineInterface): Promise<Maquina | undefined> {
  try {
    const r = await $.process.run(['sysctl', '-n', 'vm.loadavg', 'hw.ncpu', 'kern.memorystatus_level', 'hw.memsize', 'vm.swapusage'], { timeoutMs: 2000 })
    return r.exitCode === 0 ? lerMaquina(r.stdout) : undefined
  } catch {
    return undefined
  }
}

/** Mede, calcula o limite (LEAN_MAX_AGENTES, depois max_agentes, sobrepõem o do hardware) e guarda no board para o /lean-time desenhar. */
async function medirEGuardar($: EngineInterface): Promise<{ m?: Maquina; max: number; conta: string }> {
  const m = await medir($)
  // cada sessão do Claude Code é um processo `claude` (os agentes rodam dentro dele); sem pgrep, conta só esta
  const sessoes = await $.process.run(['pgrep', '-x', 'claude'], { timeoutMs: 2000 }).then(r => Math.max(1, r.stdout.split('\n').filter(Boolean).length), () => 1)
  const total = limiteDe(m)
  const env = Number((await $.env.get('LEAN_MAX_AGENTES').catch(() => undefined)) ?? NaN)
  const teto = Number(opcoes.max_agentes ?? 0)
  const [max, conta] = !Number.isNaN(env) ? [env, 'fixado por LEAN_MAX_AGENTES']
    : teto > 0 ? [teto, 'fixado no /config']
    : [cota(total, sessoes), contaTxt(total, sessoes)]
  if (m) await update($, board, b => ({ ...b, maq: m, limite: liga('trava') ? max : 0, conta }))
  avisar($, m)
  return { m, max, conta }
}

let nivel: ReturnType<typeof pressao> = 'ok'
/** Toast quando a pressão sobe de nível; não repete enquanto fica no mesmo. */
function avisar($: EngineInterface, m?: Maquina) {
  const novo = pressao(m)
  if (liga('aviso_pressao') && m && novo !== 'ok' && novo !== nivel) $.ui.toast(`Tailor.ia Lean: pressão ${novo} na máquina (${maquinaTxt(m)})`, { timeoutMs: 8000 })
  nivel = novo
}

const faixaDe = (pct: number) => (pct >= 90 ? 90 : pct >= 80 ? 80 : 0)
const faixas = new Map<string, number>()
/** Janela de rate limit (5h, 7d) que cruzou 80% ou 90%: o texto do aviso, uma vez por faixa. */
export const avisoLimite = (kind: string, pct: number): string | undefined => {
  const f = faixaDe(pct)
  const antes = faixas.get(kind) ?? 0
  faixas.set(kind, f)
  return f > antes ? `Tailor.ia Lean: limite ${kind} em ${pct}%` : undefined
}

// session.start do painel chama isto (um hook sem matcher por evento no plugin).
export async function timeStart($: EngineInterface) {
  if (liga('paineis')) await $.command.register({ name: 'lean-time', description: 'Abre o painel do time de agentes (líder, colegas por papel, tarefas, log)' })
  const now = await $.clock.now()
  await update($, board, b => (b.startedAt ? b : { ...b, startedAt: now }))
  // travado/falhou só o roster do engine conta, então lê a cada 1,5 s;
  // o fim e a retomada chegam por turn.complete / agent.spawn (o roster pode manter "running").
  stopPoll?.()
  let tick = 0
  const t = $.clock.every(1500, () => {
    void (async () => {
      const list = await $.agent.list()
      // na abertura e a cada ~15 s: atualiza a linha da máquina e avisa se apertou no meio da rodada
      if (tick++ % 10 === 0 && (liga('paineis') || liga('aviso_pressao'))) await medirEGuardar($).catch(() => undefined)
      const at = await $.clock.now()
      await update($, board, b => {
        let changed = false
        const mates = b.mates.map(m => {
          const live = list.find(a => a.id === m.id)
          const status = live ? live.status : isRunning(m) ? 'completed' : m.status
          if (status === m.status || (RUNNING.includes(status) && !isRunning(m))) return m
          changed = true
          return { ...m, status }
        })
        if (!changed) return b
        let nb: Board = { ...b, mates }
        for (const m of mates) {
          const old = b.mates.find(x => x.id === m.id)
          if (old && old.status !== m.status) nb = say(nb, m.name, `${old.status} → ${m.status}`, at)
        }
        return nb
      })
      await footer($)
    })().catch(() => undefined) // o poll nunca derruba o painel
  })
  stopPoll = () => t.cancel()
}

// turn.complete do painel chama isto.
// `tokens`: o usage do turno (TurnUsage é por turno, então soma).
export async function timeTurnDone($: EngineInterface, agentId?: string, tokens = 0) {
  const at = await $.clock.now()
  await update($, board, b0 => {
    // o total soma todo turno, até de colega que já saiu dos 6 guardados
    const b = { ...b0, tokens: b0.tokens + tokens }
    if (!agentId) return { ...b, leadBusy: false, leadTokens: b.leadTokens + tokens }
    const m = b.mates.find(x => x.id === agentId)
    if (!m) return b
    const nb = { ...b, mates: b.mates.map(x => (x.id === agentId ? { ...x, tokens: x.tokens + tokens } : x)) }
    // turno do subagente acabou (relatório entregue): fim, até uma mensagem retomá-lo
    return isRunning(m) ? say(setStatus(nb, agentId, 'completed'), m.name, `entregou · ${k(tokens)} tokens`, at) : nb
  })
  await footer($)
}

// tool.call do painel chama isto depois do next(e).
export async function timeToolCall($: EngineInterface, e: ToolCallInput, ran: ToolCallResult) {
  try {
    const who = await read($, board).then(b => mateName(b, e.agentId))
    const at = await $.clock.now()
    await update($, board, b => {
      // turn.start do líder não chega a este módulo: tool.call do principal também marca o líder ocupado
      let nb = e.agentId ? b : { ...b, leadBusy: true }
      if (e.agentId) {
        nb = { ...nb, mates: nb.mates.map(m => (m.id === e.agentId ? { ...m, tools: m.tools + 1, lastTool: e.tool } : m)) }
      }
      if (e.tool === 'SendMessage') {
        const i = { to: typeof e.to === 'string' ? e.to : undefined, summary: e.summary, message: e.message as unknown }
        const txt = i.summary || (typeof i.message === 'string' ? i.message : '')
        nb = say(nb, who, `mensagem → ${i.to ?? '?'}: ${txt}`, at)
      } else if (e.tool === 'TaskCreate' && 'result' in ran && ran.result) {
        const task = (ran.result as { task?: { id: string; subject: string } }).task
        if (task) nb = say({ ...nb, tasks: [...nb.tasks, { id: task.id, subject: task.subject, status: 'pending', owner: '' }] }, who, `tarefa nova: ${task.subject}`, at)
      } else if (e.tool === 'TaskUpdate') {
        const id = typeof e.taskId === 'string' ? e.taskId : undefined
        const t = nb.tasks.find(x => x.id === id)
        if (t) {
          const gone = (e.status as unknown) === 'deleted'
          const status = taskStatus(e.status)
          const owner = typeof e.owner === 'string' ? e.owner : undefined
          nb = {
            ...nb,
            tasks: gone ? nb.tasks.filter(x => x.id !== id) : nb.tasks.map(x => (x.id === id ? { ...x, status: status ?? x.status, owner: owner ?? x.owner } : x)),
          }
          // status e dono na mesma chamada: uma linha de log só
          const what = [gone ? 'apagada' : status && status !== t.status ? status : '', owner && owner !== t.owner ? '→ ' + owner : '']
            .filter(Boolean)
            .join(' ')
          if (what) nb = say(nb, who, `${t.subject}: ${what}`, at)
        }
      } else if (e.tool === 'TodoWrite' && !e.agentId) {
        // troca só as tarefas do TodoWrite: as do TaskCreate ficam
        const todos = (e.todos ?? []).flatMap(t => {
          const status = taskStatus(t.status)
          return typeof t.content === 'string' && status ? [{ subject: t.content, status }] : []
        })
        nb = { ...nb, tasks: [...nb.tasks.filter(x => !x.id.startsWith('todo-')), ...todos.map((t, i) => ({ id: 'todo-' + i, ...t, owner: '' }))] }
      } else if (!e.agentId && e.tool !== 'Agent') {
        nb = say(nb, who, e.tool, at) // Agent já loga "delega" no agent.spawn
      }
      return nb
    })
    await footer($)
  } catch (err) { void err }
}

export const registerTime = (on: Parameters<Register>[0]) => {
  on('command.run', { command: 'lean-time' }, async ($, e) => {
    // `/lean-time 30`: altura pedida no modo inline (acima do prompt); no dock lateral o engine ignora
    const rows = Number.parseInt(e.args ?? '', 10)
    const { isPlaced } = await $.ui.open({ id: PANE, title: 'Time de agentes', ...(rows > 0 ? { rows } : {}) })
    return { text: isPlaced ? 'Painel do time aberto.' : 'Painel pedido; aparece quando o terminal tiver largura.' }
  })

  // só o usuário digitando (composer, ou bridge do celular/web) marca rodada nova; aviso de
  // subagente também chega aqui (task-notification, peer) e não pode limpar o time
  on('prompt.submit', async ($, e, next) => {
    if (!e.command && !e.isMeta && USER_ORIGINS.includes(e.origin.kind)) await update($, board, b => ({ ...b, fresh: true })).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const id = e.agentId
    await update($, board, b => (id ? setStatus(b, id, 'running') : { ...b, leadBusy: true }))
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    // falha da trava nunca derruba o spawn: sem leitura, deixa passar
    const motivo = await (async () => {
      if (!liga('trava') && !liga('trava_pressao')) return undefined
      const { m, max, conta } = await medirEGuardar($)
      const b = await read($, board)
      const why = trava(liga('trava') ? b.mates.filter(isRunning).length : 0, max, liga('trava_pressao') ? m : undefined, conta)
      if (why) {
        const at = await $.clock.now()
        await update($, board, x => say(x, 'líder', `trava: agente recusado, ${why.split(' (')[0]}`, at))
        $.ui.toast(`Tailor.ia Lean recusou um agente: ${why}`, { timeoutMs: 8000 })
      }
      return why
    })().catch(() => undefined)
    if (motivo) return { deny: `Trava do Tailor.ia Lean: ${motivo}. Não relance agora: espere um colega terminar ou faça este passo direto, sem agente.` }
    const r = await next(e)
    // painel nunca derruba o spawn
    if (r.agentId) try {
      const id = r.agentId
      const name = (r.teammateId ?? '').split('@')[0] || e.description || e.subagentType
      const at = await $.clock.now()
      await update($, board, b => {
        // SendMessage a um colega já terminado: mesmo id, mesmo card; só volta a rodar
        if (e.resume && b.mates.some(m => m.id === id)) return withPeak(say(setStatus(b, id, 'running'), 'líder', `retoma → ${mateName(b, id)}`, at))
        // rodada nova: sai quem já entregou; quem ainda roda fica
        const keep = b.fresh ? b.mates.filter(isRunning) : b.mates
        const cleared = b.mates.length - keep.length
        const nb0 = cleared ? say({ ...b, mates: keep }, 'líder', `nova rodada (${cleared} colegas saem)`, at) : b
        const mate: Mate = { id, name, role: e.subagentType.replace(/^tailor-ia-lean:/, ''), desc: e.description, model: r.model, status: 'running', tools: 0, lastTool: '', tokens: 0 }
        return withPeak(say({ ...nb0, fresh: false, mates: [...nb0.mates.filter(m => m.id !== id), mate].slice(-6) }, 'líder', `delega → ${name} (${modelLabel(r.model)})`, at))
      })
      await footer($)
    } catch (err) { void err }
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    // Barra fina: ━ na cor do nível, ─ apagado, e a porcentagem (a barra para em 100%, o número não).
    // `alta` e `critica`: os mesmos cortes de pressao(), para a barra e a pressão nunca discordarem.
    const medidor = (pct: number, alta: number, critica: number, w = 10) => {
      const p = Math.max(0, Math.round(pct))
      const f = Math.round((Math.min(p, 100) / 100) * w)
      const cor = p > critica ? COR.crítica : p > alta ? COR.alta : COR.ok
      return <Text><Text color={cor}>{'━'.repeat(f)}</Text><Text dimColor>{'─'.repeat(w - f)}</Text> <Text bold color={cor}>{p}%</Text></Text>
    }
    const b = await read($, board)
    const cols = e.viewport?.columns ?? 100
    const phase = phaseOf(b)
    const tasks = tasksOf(b)
    const done = tasks.filter(t => t.status === 'completed').length
    const delivered = b.mates.filter(m => m.status === 'completed').length
    const models = [...new Set(b.mates.map(m => modelLabel(m.model)))]
    const W = Math.max(8, Math.min(16, Math.floor(cols / 10)))
    const rows = e.viewport?.rows ?? 40
    const logRoom = Math.max(3, rows - 30)

    const check = (label: string, lit: boolean) => (
      <Text color={lit ? REVIEW : undefined} bold={lit} dimColor={!lit}>
        {lit ? '◆' : '◇'} {label}
      </Text>
    )

    return (
      <Box flexDirection="column">
        <Text bold>
          TIME DE AGENTES · <Text color={LEAD}>LÍDER COORDENA</Text> · <Text color={MATE}>{models.join(' + ') || 'colegas'} CONSTROEM</Text>
        </Text>
        <Text>
          <Text color={LEAD}>■ líder</Text>  <Text color={MATE}>■ colegas</Text>  <Text color={TASK}>■ tarefas</Text>  <Text color={REVIEW}>■ revisão</Text>
        </Text>
        {b.maq && (
          <Box flexDirection="column" borderStyle="round" borderColor={COR[pressao(b.maq)]} paddingX={1}>
            <Text wrap="truncate-end">
              <Text bold>máquina</Text> · pressão <Text bold color={COR[pressao(b.maq)]}>{pressao(b.maq)}</Text>
              <Text dimColor>  │  </Text>agentes <Text bold color={b.limite && b.mates.filter(isRunning).length >= b.limite ? COR.alta : undefined}>{b.mates.filter(isRunning).length}/{b.limite || '∞'}</Text>
              <Text dimColor> · {b.conta}</Text>
            </Text>
            <Text wrap="truncate-end">
              CPU {medidor((b.maq.load / b.maq.ncpu) * 100, 100, 200)}   RAM {medidor(100 - b.maq.memLivre, 80, 90)} de {b.maq.ramGB} GB   swap{' '}
              <Text bold color={b.maq.swapGB > b.maq.ramGB / 4 ? COR.alta : undefined}>{b.maq.swapGB} GB</Text>
            </Text>
          </Box>
        )}

        <Box flexDirection="row">
          <Box flexDirection="column" flexGrow={1}>
            {/* checkpoints e contadores dentro da caixa do líder: a coluna fixa de 26 roubava largura dos colegas */}
            <Box flexDirection="column" borderStyle="round" borderColor={LEAD} paddingX={1}>
              <Text wrap="truncate-end">
                <Text color={LEAD} bold>líder</Text> · {b.leadBusy ? 'planeja + coordena' : 'aguardando'} · {k(b.leadTokens)} tokens
                <Text dimColor>  │  </Text>time <Text bold>{b.mates.length}</Text> · rodando <Text bold>{b.mates.filter(isRunning).length}</Text> · pico <Text bold color={MATE}>{b.peak ?? 0}</Text>
              </Text>
              <Text wrap="truncate-end">
                {check('plano', phase === 'plan')}  {check('colega travado', phase === 'blocked')}  {check('concluir', phase === 'review')}
              </Text>
            </Box>

            <Box flexDirection="column" borderStyle="round" borderColor={TASK} paddingX={1}>
              <Text color={TASK} bold>
                {b.tasks.length ? 'tarefas compartilhadas' : 'tarefas (delegações)'} · {done}/{tasks.length} feitas
              </Text>
              {tasks.length === 0 && <Text dimColor>nenhuma tarefa ainda</Text>}
              {tasks.slice(-6).map(t => (
                <Text wrap="truncate-end">
                  <Text color={t.status === 'completed' ? TASK : t.status === 'in_progress' ? LEAD : undefined}>
                    {t.status === 'completed' ? '✔' : t.status === 'in_progress' ? '▶' : '·'}
                  </Text>{' '}
                  {t.subject}
                  {t.owner && t.owner !== t.subject ? <Text dimColor> ({t.owner})</Text> : null}
                </Text>
              ))}
            </Box>

            {b.mates.length === 0 && <Text dimColor>  nenhum colega ainda: delegue com Agent</Text>}
            {/* linhas de 3: os 6 colegas guardados aparecem todos, com largura para o nome */}
            {[0, 3].filter(i => i < b.mates.length).map(i => (
            <Box flexDirection="row">
              {b.mates.slice(i, i + 3).map(m => {
                const mine = ownedBy(b, m)
                const fin = mine.filter(t => t.status === 'completed').length
                const color = isStuck(m) ? 'error' : isRunning(m) ? MATE : 'inactive'
                return (
                  <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1} flexGrow={1} alignItems="center">
                    <Text bold wrap="truncate-end">{m.name}</Text>
                    <Text color={MATE}>{m.role && m.role !== 'general-purpose' ? m.role + ' · ' : ''}{modelLabel(m.model)}</Text>
                    {mine.length > 0 ? (
                      <Text>
                        <Text color={MATE}>{bar(fin, mine.length, W)}</Text> {fin}/{mine.length}
                      </Text>
                    ) : (
                      <Text dimColor>{m.tools} ferramentas</Text>
                    )}
                    <Text color={MATE}>{k(m.tokens)} tokens</Text>
                    <Text dimColor wrap="truncate-end">{m.lastTool ? 'última: ' + m.lastTool : m.desc}</Text>
                    <Text color={color}>{isRunning(m) ? '○ rodando' : m.status}</Text>
                  </Box>
                )
              })}
            </Box>
            ))}

            <Box borderStyle="round" borderColor={phase === 'review' ? REVIEW : 'inactive'} paddingX={1} alignItems="center" flexDirection="column">
              <Text color={phase === 'review' ? REVIEW : undefined} bold={phase === 'review'}>
                volta ao líder · revisar + verificar{b.mates.length ? ` · ${delivered}/${b.mates.length} entregues` : ''}
              </Text>
            </Box>
          </Box>
        </Box>

        <Box flexDirection="column" borderStyle="round" borderColor="inactive" paddingX={1}>
          <Text dimColor>log da sessão</Text>
          {b.log.length === 0 && <Text dimColor>vazio</Text>}
          {b.log.slice(-logRoom).map(l => (
            <Text wrap="truncate-end">
              <Text dimColor>{clock(l.at, b.startedAt || l.at)}</Text>{'  '}
              <Text color={l.who === 'líder' ? LEAD : MATE}>{l.who.padEnd(12)}</Text>{'  '}
              {l.text}
            </Text>
          ))}
        </Box>
      </Box>
    )
  })

  on('session.end', async (_$, e, next) => {
    stopPoll?.()
    return next(e)
  })
}

// ---- /lean-painel ----

// Painel ao vivo do modo enxuto: quem está fazendo o trabalho (principal ou
// batedor/operario/revisor), em que modelo, e quanto contexto foi relido.
const PAINEL = 'lean-painel'
const TITULO = 'Tailor.ia Lean'
const LEAN = ['batedor', 'operario', 'revisor']

const zero: Totais = {
  turnos: 0,
  relido: 0,
  escrito: 0,
  saida: 0,
  ferramentasPrincipal: 0,
  ferramentasAgentes: 0,
}
const delegacoes = atom({ plugin: 'tailor-ia-lean', key: 'delegacoes' } as const, [] as Delegacao[], {
  shape: 'delegacoes-2',
})
const totais = atom({ plugin: 'tailor-ia-lean', key: 'totais' } as const, zero, { shape: 'totais-1' })
// Relógio do painel: só anda enquanto há agente rodando, para o "há Xs" e o contador ao vivo.
// Hora sempre de $.clock.now(): Date.now() no módulo do mod não anda.
const agora = atom({ plugin: 'tailor-ia-lean', key: 'agora' } as const, 0, { shape: 'agora-1' })
// Agente de outra sessão ou que perdeu o fim (reload do plugin) não fica "rodando" para sempre.
const VENCE_MS = 60 * 60_000

const seg = (ms = 0) => (ms >= 60_000 ? `${Math.round(ms / 60_000)}min` : `${Math.round(ms / 1000)}s`)
const curto = (m?: string) => (m ? m.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '?')
const tipoCurto = (t: string) => t.replace(/^tailor-ia-lean:/, '')
// O painel nunca pode travar uma ferramenta: falha de registro é ignorada.
const seguro = (p: Promise<unknown>) => p.catch(() => undefined)

export const register: Register = (on, options) => {
  opcoes = options
  on('agent.offer', ($, e, next) => (desligado('agente', e.agent) ? { isOffered: false } : next(e)))
  // o engine não tem evento para tirar a skill da lista do modelo: some do menu e, se chamada, responde que está desligada
  on('command.describe', ($, e, next) => next(desligado('skill', e.command) ? { ...e, isHidden: true } : e))
  on('skill.prompt', ($, e, next) =>
    desligado('skill', e.skill) ? { text: `A skill ${e.skill} está desligada no /config. Avise a pessoa e siga sem ela.` } : next(e))
  registerTime(on)
  on('session.start', async ($, e, next) => {
    if (liga('paineis')) await $.command.register({
      name: 'lean-painel',
      description: 'Abre o painel ao vivo do Tailor.ia Lean (árvore de agentes por rodada, modelos, contexto relido)',
    })
    await seguro(timeStart($))
    void $.clock.every(2000, async () => {
      const l = await read($, delegacoes).catch(() => [] as Delegacao[])
      if (l.some(d => d.status === 'rodando' || d.status === 'fundo')) {
        const now = await $.clock.now()
        await seguro(update($, agora, () => now))
      }
    })
    return next(e)
  })

  on('session.measure', ($, e, next) => {
    if (liga('aviso_limite')) for (const r of e.rateLimits) {
      const txt = avisoLimite(r.kind, r.percentUsed)
      if (txt) $.ui.toast(txt, { timeoutMs: 8000 })
    }
    return next(e)
  })

  on('command.run', { command: 'lean-painel' }, async $ => {
    await $.ui.open({ id: PAINEL, title: TITULO })
    return { text: 'Painel do Tailor.ia Lean aberto.' }
  })

  on('tool.call', async ($, e, next) => {
    await seguro(update($, totais, t =>
      e.agentId
        ? { ...t, ferramentasAgentes: t.ferramentasAgentes + 1 }
        : { ...t, ferramentasPrincipal: t.ferramentasPrincipal + 1 },
    ))
    if (e.tool !== 'Agent') {
      const r = await next(e)
      await timeToolCall($, e, r)
      return r
    }
    // Rodada = turno do principal em que o agente nasceu; agentes da mesma rodada rodam em paralelo.
    const rodada = (await read($, totais).catch(() => zero)).turnos
    const inicio = await $.clock.now()

    const d: Delegacao = {
      id: e.tool_use_id,
      tipo: e.subagent_type ?? 'general-purpose',
      descricao: e.description,
      modelo: e.model,
      status: 'rodando',
      inicio,
      rodada,
      pai: e.agentId,
    }
    await seguro(update($, delegacoes, l => [...l, d].slice(-50)))
    const r = await next(e)

    let fim: Partial<Delegacao>
    if (r.deny !== undefined || r.isError) fim = { status: 'erro' }
    else {
      const res = r.result as Partial<{
        resolvedModel: string
        totalTokens: number
        totalToolUseCount: number
        totalDurationMs: number
        agentId: string
      }>
      // Sem totalTokens = agente lançado em segundo plano; o fim chega depois.
      fim =
        res?.totalTokens === undefined
          ? { status: 'fundo', agentId: res?.agentId }
          : {
              status: 'feito',
              agentId: res.agentId,
              modelo: res.resolvedModel ?? d.modelo,
              tokens: res.totalTokens,
              ferramentas: res.totalToolUseCount,
              ms: res.totalDurationMs,
            }
    }
    await seguro(update($, delegacoes, l => l.map(x => (x.id === d.id ? { ...x, ...fim } : x))))
    await timeToolCall($, e, r)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const u = e.usage
    const tok = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens : undefined
    if (e.agentId) {
      // Fim de agente lançado em segundo plano: o tool.call já voltou, o custo chega aqui.
      await seguro(
        update($, delegacoes, l =>
          l.map(x =>
            x.agentId === e.agentId && x.status === 'fundo'
              ? { ...x, status: 'feito' as const, modelo: u?.model ?? x.modelo, tokens: tok }
              : x,
          ),
        ),
      )
    } else if (u) {
      await seguro(update($, totais, t => ({
        ...t,
        turnos: t.turnos + 1,
        relido: t.relido + u.input_tokens + u.cache_read_input_tokens,
        escrito: t.escrito + u.cache_creation_input_tokens,
        saida: t.saida + u.output_tokens,
        modelo: u.model,
      })))
    }
    await seguro(timeTurnDone($, e.agentId, tok))
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PAINEL }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const l = await read($, delegacoes)
    const t = await read($, totais)
    const tick = await read($, agora)
    const ja = Math.max(tick, await $.clock.now())
    const vivo = (d: Delegacao) =>
      (d.status === 'rodando' || d.status === 'fundo') && (!d.inicio || ja - d.inicio < VENCE_MS)
    const total = t.ferramentasPrincipal + t.ferramentasAgentes
    const pct = total ? Math.round((t.ferramentasAgentes / total) * 100) : 0
    const rodando = l.filter(vivo).length

    const porModelo = new Map<string, { n: number; tok: number }>()
    for (const d of l) {
      const m = curto(d.modelo)
      const v = porModelo.get(m) ?? { n: 0, tok: 0 }
      porModelo.set(m, { n: v.n + 1, tok: v.tok + (d.tokens ?? 0) })
    }

    // Árvore: principal → rodada (quando há paralelo) → agente → subagentes.
    type Linha = { txt: string; color?: string; dim?: boolean }
    const filhos = new Map<string, Delegacao[]>()
    for (const d of l) if (d.pai) filhos.set(d.pai, [...(filhos.get(d.pai) ?? []), d])
    const raizes = l.filter(d => !d.pai)
    const rodadas: Delegacao[][] = []
    for (const d of raizes) {
      const ult = rodadas[rodadas.length - 1]
      if (ult && ult[0]?.rodada !== undefined && ult[0].rodada === d.rodada) ult.push(d)
      else rodadas.push([d])
    }
    const icone = (d: Delegacao) =>
      d.status === 'rodando' ? '▶' : d.status === 'erro' ? '✕' : d.status === 'fundo' ? '…' : '✓'
    const rotulo = (d: Delegacao) => {
      const quanto =
        d.tokens !== undefined ? k(d.tokens) : d.inicio && vivo(d) ? `há ${seg(ja - d.inicio)}` : vivo(d) ? '' : 'sem fim'
      return `${icone(d)} ${tipoCurto(d.tipo)} · ${curto(d.modelo)}${quanto ? ` · ${quanto}` : ''} · ${d.descricao}`
    }
    const cor = (d: Delegacao): Linha => ({
      txt: '',
      color:
        d.status === 'erro' ? 'error' : vivo(d) ? 'warning' : LEAN.includes(tipoCurto(d.tipo)) ? 'success' : undefined,
      dim: d.status === 'feito' || (d.status !== 'erro' && !vivo(d)),
    })
    const linhas: Linha[] = []
    const agente = (d: Delegacao, pre: string, ultimo: boolean) => {
      linhas.push({ ...cor(d), txt: `${pre}${ultimo ? '└─ ' : '├─ '}${rotulo(d)}` })
      const fs = d.agentId ? filhos.get(d.agentId) ?? [] : []
      fs.forEach((f, i) => agente(f, pre + (ultimo ? '   ' : '│  '), i === fs.length - 1))
    }
    rodadas.forEach((g, gi) => {
      const ultG = gi === rodadas.length - 1
      if (g.length === 1) return agente(g[0]!, '', ultG)
      const ativos = g.filter(vivo).length
      linhas.push({
        txt: `${ultG ? '└─ ' : '├─ '}⇉ ${g.length} em paralelo${ativos ? ` · ${ativos} rodando` : ''}`,
        color: ativos ? 'warning' : undefined,
        dim: !ativos,
      })
      g.forEach((d, i) => agente(d, ultG ? '   ' : '│  ', i === g.length - 1))
    })

    const sala = Math.max(4, (e.viewport?.rows ?? 30) - 8 - porModelo.size)
    const visiveis = linhas.slice(-sala)
    const caixa = { borderStyle: 'round', flexDirection: 'column', paddingX: 1 } as const

    return (
      <Box flexDirection="column" gap={1}>
        <Box {...caixa} borderColor={rodando ? 'warning' : undefined}>
          <Text bold>
            {curto(t.modelo)} · principal{rodando ? ` · ${rodando} rodando` : ''}
          </Text>
          <Text dimColor>
            {t.turnos} turnos · relido {k(t.relido)} · saída {k(t.saida)} · {pct}% das ferramentas em agentes
          </Text>
          {linhas.length === 0 && <Text dimColor>Nenhuma delegação ainda. Tudo no principal.</Text>}
          {linhas.length > visiveis.length && <Text dimColor>⋮ {linhas.length - visiveis.length} linhas acima</Text>}
          {visiveis.map(x => (
            <Text wrap="truncate-end" color={x.color} dimColor={x.dim}>
              {x.txt}
            </Text>
          ))}
        </Box>

        {porModelo.size > 0 && (
          <Box {...caixa}>
            <Text bold>Por modelo</Text>
            {[...porModelo.entries()]
              .sort((a, b) => b[1].tok - a[1].tok)
              .map(([m, v]) => (
                <Text>
                  {m} · {v.n} {v.n === 1 ? 'agente' : 'agentes'} · {k(v.tok)} tok
                </Text>
              ))}
          </Box>
        )}
      </Box>
    )
  })
}
