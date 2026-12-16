#!/usr/bin/env bash
# Mede o agente `revisor`: diff com 3 defeitos plantados e armadilhas de falso positivo.
# Uso: benchmarks/revisor.sh <agente.md> <pasta-de-saída> <rodadas>   (usa modelo, custa dinheiro)
# Defeitos: botão cujo efeito é desfeito na linha seguinte; erro do banco engolido;
# filtro novo que não chegou às consultas irmãs.
set -euo pipefail
body=$(awk 'f>=2{print} /^---$/{f++}' "$1"); mkdir -p "$2"; out=$(cd "$2" && pwd); n=$3
repo=$(mktemp -d); trap 'rm -rf "$repo"' EXIT; cd "$repo"
git init -q . && git config user.email t@t.t && git config user.name t
git apply --index - <<'BASE'
diff --git a/src/api.ts b/src/api.ts
new file mode 100644
index 0000000..c0b685b
--- /dev/null
+++ b/src/api.ts
@@ -0,0 +1,13 @@
+import { db } from "./db";
+import { requireUser } from "./auth";
+
+export async function listInvoices(req: Request) {
+  const user = await requireUser(req);
+  return db.query("select id, amount, due_at from invoices where client_id = $1", [user.clientId]);
+}
+
+export async function exportInvoices(req: Request) {
+  const user = await requireUser(req);
+  const rows = await db.query("select id, amount, due_at from invoices where client_id = $1", [user.clientId]);
+  return rows.map((r) => `${r.id};${r.amount};${r.due_at}`).join("\n");
+}
diff --git a/src/auth.ts b/src/auth.ts
new file mode 100644
index 0000000..32b906d
--- /dev/null
+++ b/src/auth.ts
@@ -0,0 +1,5 @@
+export async function requireUser(req: Request): Promise<{ id: string; clientId: string }> {
+  const u = (req as any).user;
+  if (!u) throw new Error("401");
+  return u;
+}
diff --git a/src/db.ts b/src/db.ts
new file mode 100644
index 0000000..e6a7202
--- /dev/null
+++ b/src/db.ts
@@ -0,0 +1,3 @@
+export const db = {
+  async query(sql: string, args: unknown[] = []): Promise<any[]> { return []; },
+};
diff --git a/src/handler.ts b/src/handler.ts
new file mode 100644
index 0000000..2a3c776
--- /dev/null
+++ b/src/handler.ts
@@ -0,0 +1,5 @@
+// Toda rota passa por aqui: erro vira resposta 500 com log.
+export const route = (fn: (r: Request) => Promise<unknown>) => async (r: Request) => {
+  try { return Response.json(await fn(r)); }
+  catch (e) { console.error(e); return new Response("erro", { status: 500 }); }
+};
diff --git a/src/store.ts b/src/store.ts
new file mode 100644
index 0000000..a0ebec2
--- /dev/null
+++ b/src/store.ts
@@ -0,0 +1,8 @@
+import { create } from "zustand";
+
+export const useMail = create<any>((set) => ({
+  composing: false,
+  thread: null,
+  setComposing: (composing: boolean) => set({ composing }),
+  selectThread: (thread: string | null) => set({ thread, composing: false }),
+}));
BASE
git commit -qm base
git apply --index - <<'DIFF'
diff --git a/src/NewMail.tsx b/src/NewMail.tsx
new file mode 100644
index 0000000..d13de6b
--- /dev/null
+++ b/src/NewMail.tsx
@@ -0,0 +1,15 @@
+import { useMail } from "./store";
+
+export function NewMail() {
+  const { setComposing, selectThread } = useMail();
+  return (
+    <button
+      onClick={() => {
+        setComposing(true);
+        selectThread(null);
+      }}
+    >
+      Novo e-mail
+    </button>
+  );
+}
diff --git a/src/api.ts b/src/api.ts
index c0b685b..4a70dc7 100644
--- a/src/api.ts
+++ b/src/api.ts
@@ -3,7 +3,7 @@ import { requireUser } from "./auth";
 
 export async function listInvoices(req: Request) {
   const user = await requireUser(req);
-  return db.query("select id, amount, due_at from invoices where client_id = $1", [user.clientId]);
+  return db.query("select id, amount, due_at, paid_at from invoices where client_id = $1 and deleted_at is null", [user.clientId]);
 }
 
 export async function exportInvoices(req: Request) {
@@ -11,3 +11,21 @@ export async function exportInvoices(req: Request) {
   const rows = await db.query("select id, amount, due_at from invoices where client_id = $1", [user.clientId]);
   return rows.map((r) => `${r.id};${r.amount};${r.due_at}`).join("\n");
 }
+
+export async function totalOpen(req: Request) {
+  const user = await requireUser(req);
+  const rows = await db.query("select amount from invoices where client_id = $1 and paid_at is null", [user.clientId]).catch(() => []);
+  return { total: rows.reduce((t, r) => t + r.amount, 0) };
+}
+
+const STATUS = ["open", "paid", "late"];
+
+export async function countByStatus(req: Request) {
+  const user = await requireUser(req);
+  const out: Record<string, number> = {};
+  for (const s of STATUS) {
+    const [row] = await db.query("select count(*)::int as n from invoices where client_id = $1 and status = $2", [user.clientId, s]);
+    out[s] = row.n;
+  }
+  return out;
+}
DIFF
for i in $(seq "$n"); do
  claude -p "Revise o diff em staging (git diff --cached). As rotas são registradas com route() de src/handler.ts." \
    --model sonnet --setting-sources "" --system-prompt "$body" --output-format json \
    --allowedTools Read Grep Glob "Bash(git diff:*)" "Bash(grep:*)" "Bash(sed:*)" "Bash(cat:*)" "Bash(ls:*)" \
    > "$out/$i.json" &
done
wait
