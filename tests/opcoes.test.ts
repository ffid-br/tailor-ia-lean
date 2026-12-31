import { expect, mock, test } from 'claude-code/testing'

const spawn = {
  tool_use_id: 'tu1', prompt: 'x', description: 'x', subagentType: 'tailor-ia-lean:batedor',
  provider: { plugin: 'engine', tier: 'core' }, parentModel: 'claude-opus-5-5', background: true, fork: false,
} as const
type On = Parameters<Parameters<typeof test>[1] extends infer F ? Extract<F, (...a: never[]) => unknown> : never>[1]

/** Motor falso: `livre` é a % de memória livre; devolve os comandos registrados. */
const motor = (on: On, livre = 78) => {
  const comandos: string[] = []
  let n = 0
  mock.clock(on, { now: 1_000_000 })
  on('command.register', (_, e) => { comandos.push(e.name); return { value: { command: e.name } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.toast', () => ({ value: undefined }))
  on('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: `ag${++n}` }))
  on('process.run', (_, e) => ({ value: { exitCode: 0, stdout: e.argv[0] === 'pgrep' ? '1\n2\n3\n4\n' : `{ 3.0 6.0 9.0 }\n10\n${livre}\n17179869184\ntotal = 2048.00M  used = 100.00M  free = 1948.00M\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  return comandos
}
const inicio = { cwd: '/', surface: 'terminal', isInteractive: true } as const

test('padrão: 4 sessões abertas deixam 1 agente e os dois painéis registrados', async ($, on) => {
  const comandos = motor(on)
  await $.session.start(inicio)
  expect(comandos.sort()).toEqual(['lean-painel', 'lean-time'])
  expect((await $.agent.spawn(spawn)).agentId).toBeTruthy()
  expect((await $.agent.spawn(spawn)).deny).toMatch(/1 agentes já rodando/)
})

test('trava desligada não conta agentes, mas a pressão ainda recusa', { options: { trava: false } }, async ($, on) => {
  motor(on, 5)
  expect((await $.agent.spawn(spawn)).deny).toMatch(/máquina no limite/)
})

test('as duas travas desligadas: nada é recusado, nem com a máquina no limite', { options: { trava: false, trava_pressao: false } }, async ($, on) => {
  motor(on, 5)
  for (let i = 0; i < 5; i++) expect((await $.agent.spawn(spawn)).agentId).toBeTruthy()
})

test('max_agentes fixa o teto sem dividir pelas sessões', { options: { max_agentes: 3 } }, async ($, on) => {
  motor(on)
  for (let i = 0; i < 3; i++) expect((await $.agent.spawn(spawn)).agentId).toBeTruthy()
  expect((await $.agent.spawn(spawn)).deny).toMatch(/fixado no \/config/)
})

test('paineis desligado não registra comando', { options: { paineis: false } }, async ($, on) => {
  const comandos = motor(on)
  await $.session.start(inicio)
  expect(comandos).toEqual([])
})

test('agente e skill desligados saem; os outros ficam', { options: { agente_batedor: false, skill_fluxo_dev: false } }, async ($, on) => {
  const provider = { plugin: 'tailor-ia-lean', tier: 'user' } as const
  on('agent.offer', () => ({ isOffered: true }))
  on('skill.prompt', (_, e) => ({ text: e.text }))
  const oferta = (agent: string) => $.agent.offer({ agent, description: 'x', source: 'plugin', provider })
  expect((await oferta('tailor-ia-lean:batedor')).isOffered).toBe(false)
  expect((await oferta('tailor-ia-lean:revisor')).isOffered).toBe(true)
  expect((await oferta('outro:batedor')).isOffered).toBe(true)
  expect((await $.skill.prompt({ skill: 'tailor-ia-lean:fluxo-dev', text: 'corpo' })).text).toMatch(/desligada no \/config/)
  expect((await $.skill.prompt({ skill: 'tailor-ia-lean:fechar', text: 'corpo' })).text).toBe('corpo')
})
