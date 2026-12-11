#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
bash scripts/verify/f-docs.sh
node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const units = [
  { pr: 10, merge: '6836b06', head: 'cfa5d4d', doc: 'identity-data', script: 'g-identity-data' },
  { pr: 11, merge: '53c9cb7', head: 'fdad1ca', doc: 'project-agents', script: 'h-project-agents' },
  { pr: 12, merge: '2b814eb', head: 'bf7ffa4', doc: 'chat-dm', script: 'i-chat' },
  { pr: 13, merge: 'da4aebb', head: 'dc11b8a', doc: 'info-hub', script: 'j-info-hub' },
  { pr: 14, merge: 'd8f4e2b', head: '872e62d', doc: 'acceptance', script: 'k-acceptance' },
];
const p3Units = [
  { pr: 19, merge: '34b078e', head: 'dcd1ddd' },
  { pr: 20, merge: 'a73770c', head: '32eac6c' },
  { pr: 21, merge: '0d51b1f', head: 'e51fe69' },
  { pr: 22, merge: '55da85f', head: 'eb4d141' },
  { pr: 23, merge: 'e5e2b4e', head: 'aa41061' },
];
const failures = [];
const totals = { paths: 0, commands: 0, evidence: 0, commits: 0, external: 0 };
const check = (condition, message) => {
  if (!condition) failures.push(message);
};
const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    check(false, `git ${args.join(' ')} failed`);
    return '';
  }
};
// 历史断言只在 main 上成立：特性分支可以从 P2/P3 合入之前展开，距离断言会假红。
const onMain = (() => {
  const ref = process.env.SPROUT_VERIFY_REF ?? '';
  if (ref) return ref === 'main' || ref === 'refs/heads/main';
  try {
    return execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'main';
  } catch {
    return false;
  }
})();
const slug = (heading) => heading.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}_\-\s]/gu, '').replace(/ /g, '-');
const withoutFences = (text) => text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '');
/**
 * 证据提交必须留在历史里，不只是留在对象库里。
 *
 * 只问 `cat-file -e` 会在工作副本里放过被 rebase 重写、分支又删掉的提交：那些对象
 * 还躺在本地，CI 全新克隆里却不存在，于是本地绿、CI 红。从任何一个 ref 都能走到的
 * 提交才和读文档的人看到的一致。
 */
const historicalCommits = new Set(
  execFileSync('git', ['rev-list', '--all'], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 120000 })
    .split('\n')
    .filter(Boolean),
);
const fullCommit = (sha) => {
  try {
    return execFileSync('git', ['rev-parse', `${sha}^{commit}`], { encoding: 'utf8', timeout: 10000 }).trim();
  } catch {
    return null;
  }
};
const commitExists = (sha) => {
  const full = fullCommit(sha);
  return full !== null && historicalCommits.has(full);
};
const requireHistorical = (sha, label) => {
  const full = fullCommit(sha);
  if (full === null) throw new Error(`${label}: commit ${sha} does not resolve`);
  if (!historicalCommits.has(full)) throw new Error(`${label}: commit ${sha} is not reachable from any ref, so a fresh clone cannot show it`);
  return full;
};
const documents = new Map();
for (const file of fs.globSync('docs/**/*.md')) {
  const text = fs.readFileSync(file, 'utf8');
  const body = withoutFences(text);
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)];
  const sections = new Map();
  for (let i = 0; i < headings.length; i++) {
    sections.set(slug(headings[i][1]), body.slice(headings[i].index, headings[i + 1]?.index ?? body.length));
  }
  documents.set(path.resolve(file), { file, text, body, sections });
  for (const match of (file.startsWith('docs/p2/') ? text : '').matchAll(/(?<![\w/])src\/(?:domain|server\/functions|routes|contracts|components)\/[^\s`"'<>),;，。]+/g)) {
    const token = match[0];
    totals.paths++;
    check(token.includes('*') ? fs.globSync(token).length > 0 : fs.existsSync(token), `${file}: missing source path ${token}`);
  }
  totals.external += [...body.matchAll(/\]\(https?:\/\/[^\s)]+\)/g)].length;
}
const linksIn = (text) => [...text.matchAll(/!?\[[^\]\n]*\]\(<?([^\s)>]+)>?\)/g)].map((match) => match[1]);
const commandsIn = (text) => [...text.matchAll(/`(bash scripts\/verify\/[\w-]+\.sh)`/g)].map((match) => match[1]);
const checkEvidence = (text, source, label) => {
  const evidence = linksIn(text).filter((link) => !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)).map((link) => {
    const [file, fragment = ''] = link.split('#');
    return { file: path.resolve(path.dirname(source), decodeURIComponent(file)), fragment: decodeURIComponent(fragment) };
  }).filter((target) => target.file.startsWith(path.resolve('docs/p2') + path.sep));
  check(evidence.length > 0, `${label}: missing P2 document evidence`);
  for (const target of evidence) {
    totals.evidence++;
    check(fs.existsSync(target.file), `${label}: missing document ${target.file}`);
    check(Boolean(target.fragment) && documents.get(target.file)?.sections.has(target.fragment), `${label}: missing evidence section ${target.fragment}`);
  }
  const commands = commandsIn(text);
  check(commands.length > 0, `${label}: missing rerun command`);
  for (const command of commands) {
    totals.commands++;
    check(fs.existsSync(command.slice(5)), `${label}: missing command ${command}`);
    check(evidence.some((target) => documents.get(target.file)?.text.includes(command)), `${label}: evidence documents lack ${command}`);
  }
  return commands;
};

const plan = fs.readFileSync('docs/archive/phase-one/development-plan-functional.md', 'utf8');
const stageTable = plan.match(/^## 按依赖安排开发\n([\s\S]*?)(?=^## )/m)?.[1] ?? '';
const p2Status = stageTable.split('\n').find((line) => /^\| P2 +\|/.test(line))?.split('|')[4]?.trim() ?? '';
check(p2Status.includes('已完成') && linksIn(p2Status).includes('../../p2/summary.md'), 'P2 stage status must be completed and link to p2/summary.md');
const nextTask = plan.trim().split(/\n\s*\n/).at(-1) ?? '';
check(nextTask.startsWith('当前下一任务是 P4') && /P4[abc]/.test(nextTask) && !/下一任务是\s*P2/.test(plan) && linksIn(nextTask).includes('../../p3/summary.md#未验证项汇总'), 'final next task must point to P4a or P4b progress with P3 limits and never to P2');
const p2 = plan.match(/^## P2 [^\n]*\n([\s\S]*?)(?=^## )/m)?.[1] ?? '';
const boxes = [...p2.matchAll(/^- \[([^\]])\] (.+)$/gm)];
check(boxes.length === 6, `P2 must contain six checkboxes, found ${boxes.length}`);
const summary = documents.get(path.resolve('docs/p2/summary.md'));
check(Boolean(summary), 'missing docs/p2/summary.md');
const checklist = summary?.sections.get('p2-清单证据对照') ?? '';
const rows = checklist.split('\n').filter((line) => /^\| [1-6]，/.test(line));
check(rows.length === 6, `summary must map six checkboxes, found ${rows.length}`);
for (let i = 0; i < boxes.length; i++) {
  check(boxes[i][1] === 'x', `P2 checkbox ${i + 1} must be checked`);
  const row = rows.find((line) => line.startsWith(`| ${i + 1}，`)) ?? '';
  check(row.includes('| 已勾选 |'), `summary checkbox ${i + 1} must be checked`);
  const commands = checkEvidence(boxes[i][2], 'docs/archive/phase-one/development-plan-functional.md', `P2 checkbox ${i + 1}`);
  checkEvidence(row, 'docs/p2/summary.md', `summary checkbox ${i + 1}`);
  for (const command of commands) check(row.includes(`\`${command}\``), `summary checkbox ${i + 1} lacks ${command}`);
}
const exits = summary?.sections.get('p2-出口条件对照') ?? '';
const exitNames = ['重启后同一对话仍对应同一分身', '消息与配置保留', '两个 Project 的上下文与查询边界可验证'];
const exitRows = exits.split('\n').filter((line) => /^\| (?:重启后|消息与配置|两个 Project)/.test(line));
check(exitRows.length === 3, `summary must map three exit conditions, found ${exitRows.length}`);
for (const name of exitNames) {
  const row = exitRows.find((line) => line.split('|')[1]?.trim() === name) ?? '';
  check(Boolean(row), `missing exit condition ${name}`);
  checkEvidence(row, 'docs/p2/summary.md', `exit condition ${name}`);
}
const unitTable = summary?.sections.get('各-unit-结论与复跑入口') ?? '';
for (const unit of units) {
  const row = unitTable.split('\n').find((line) => line.includes(`PR #${unit.pr}，`)) ?? '';
  check(row.includes(`head \`${unit.head}\``) && row.includes(`merge \`${unit.merge}\``), `summary lacks PR #${unit.pr} identity`);
  check(row.includes(`${unit.doc}.md#`) && row.includes(`bash scripts/verify/${unit.script}.sh`), `summary lacks PR #${unit.pr} evidence or rerun command`);
  checkEvidence(row, 'docs/p2/summary.md', `unit PR #${unit.pr}`);
}
check(summary?.sections.has('未验证项汇总'), 'summary lacks unverified limits');

const records = plan.match(/^## 分派任务并管理完成记录\n([\s\S]*)/m)?.[1] ?? '';
const completionRows = records.split('\n').filter((line) => /^\| P2 +\|/.test(line));
check(completionRows.length === 1, `completion table must contain one P2 row, found ${completionRows.length}`);
const completion = completionRows[0] ?? '';
check(completion.includes('已完成') && completion.includes('`28d4fb2..d8f4e2b`'), 'P2 completion lacks status or commit range');
check(completion.includes('真实 Chromium') && completion.includes('重启') && completion.includes('两用户隔离'), 'P2 completion lacks verification scope');
check(/https:\/\/github\.com\/tinysnake\/sprout-mio\/actions\/runs\/\d+/.test(completion) && completion.includes('success'), 'P2 completion lacks CI URL or conclusion');
check(linksIn(completion).includes('../../p2/summary.md'), 'P2 completion lacks summary link');
for (const match of completion.matchAll(/`([0-9a-f]{7,40})(?:\.\.([0-9a-f]{7,40}))?`/g)) {
  for (const sha of match.slice(1).filter(Boolean)) {
    requireHistorical(sha, 'P2 completion');
    totals.commits++;
  }
}
const recordedPrs = [...completion.matchAll(/PR #(\d+)/g)].map((match) => Number(match[1]));
check(recordedPrs.length === units.length && units.every((unit) => recordedPrs.includes(unit.pr)), 'P2 completion PR numbers differ from merged units');
for (const unit of units) {
  check(completion.includes(`PR #${unit.pr} head \`${unit.head}\` merge \`${unit.merge}\``), `P2 completion lacks PR #${unit.pr} head or merge`);
  const subject = git('show', '-s', '--format=%s', unit.merge);
  check(subject.startsWith(`Merge pull request #${unit.pr} `), `PR #${unit.pr} differs from merge commit title`);
  check(git('rev-parse', `${unit.merge}^2`) === git('rev-parse', unit.head), `PR #${unit.pr} head differs from second merge parent`);
  git('merge-base', '--is-ancestor', unit.merge, 'd8f4e2b');
}
check(git('rev-parse', '6836b06^1') === git('rev-parse', '28d4fb2'), 'P2 implementation baseline differs from first merge parent');
const p3 = plan.match(/^## P3 [^\n]*\n([\s\S]*?)(?=^## )/m)?.[1] ?? '';
const p3Boxes = [...p3.matchAll(/^- \[([^\]])\] (.+)$/gm)];
const p3States = ['x', ' ', 'x', 'x', 'x', 'x', 'x'];
check(p3Boxes.length === p3States.length, `P3 must contain seven checkboxes, found ${p3Boxes.length}`);
const p3Summary = documents.get(path.resolve('docs/p3/summary.md'));
const p3Acceptance = documents.get(path.resolve('docs/p3/acceptance.md'));
check(Boolean(p3Summary), 'missing docs/p3/summary.md');
check(Boolean(p3Acceptance), 'missing docs/p3/acceptance.md');
const p3Rows = (p3Summary?.sections.get('p3-清单最终状态') ?? '').split('\n').filter((line) => /^\| [1-7]，/.test(line));
check(p3Rows.length === p3States.length, `P3 summary must map seven checkboxes, found ${p3Rows.length}`);
for (let i = 0; i < p3States.length; i++) {
  const box = p3Boxes[i];
  const row = p3Rows.find((line) => line.startsWith(`| ${i + 1}，`)) ?? '';
  check(box?.[1] === p3States[i], `P3 checkbox ${i + 1} must ${i === 1 ? 'remain unchecked' : 'be checked'}`);
  const status = row.split('|')[2]?.trim();
  check(status === (i === 1 ? '未勾选，部分交付' : '已勾选'), `P3 summary checkbox ${i + 1} status differs`);
  check(linksIn(box?.[2] ?? '').some((link) => link.startsWith('../../p3/')), `P3 checkbox ${i + 1} lacks P3 evidence`);
  check(linksIn(row).some((link) => link.startsWith('acceptance.md#')), `P3 summary checkbox ${i + 1} lacks acceptance evidence`);
}
check(/。部分交付[：:]/.test(p3Boxes[1]?.[2] ?? '') && linksIn(p3Boxes[1]?.[2] ?? '').includes('../../p3/summary.md#第-2-条部分交付的理由与决定'), 'P3 checkbox 2 must explain partial delivery and link to the decision');
check(p3Summary?.sections.has('第-2-条部分交付的理由与决定') && p3Summary?.sections.has('未验证项汇总') && p3Summary?.sections.has('验收家族与方法'), 'P3 summary lacks decision, limits or acceptance independence');
check(p3Acceptance?.text.includes('未完整交付（部分交付）') && p3Acceptance?.text.includes('store 未损坏'), 'P3 acceptance must retain partial delivery and corrected F2 verdict');
const p3Status = stageTable.split('\n').find((line) => /^\| P3 +\|/.test(line))?.split('|')[4]?.trim() ?? '';
check(p3Status.includes('已完成') && p3Status.includes('第 2 条部分交付') && linksIn(p3Status).includes('../../p3/summary.md'), 'P3 stage status must be completed with partial delivery and summary link');
const p3Completions = records.split('\n').filter((line) => /^\| P3 +\|/.test(line));
check(p3Completions.length === 1, `completion table must contain one P3 row, found ${p3Completions.length}`);
const p3Completion = p3Completions[0] ?? '';
check(p3Completion.includes('已完成') && p3Completion.includes('第 2 条部分交付') && linksIn(p3Completion).includes('../../p3/summary.md'), 'P3 completion lacks status, partial delivery or summary');
const p3Prs = [...p3Completion.matchAll(/PR #(\d+)/g)].map((match) => Number(match[1]));
check(p3Prs.length === p3Units.length && p3Units.every((unit) => p3Prs.includes(unit.pr)), 'P3 completion PR numbers differ from merged units');
const p3UnitTable = p3Summary?.sections.get('各-unit-结论与复跑入口') ?? '';
for (const unit of p3Units) {
  const row = p3UnitTable.split('\n').find((line) => line.includes(`PR #${unit.pr}，`)) ?? '';
  check(row.includes(`head \`${unit.head}\``) && row.includes(`merge \`${unit.merge}\``), `P3 summary lacks PR #${unit.pr} identity`);
  check(p3Completion.includes(`PR #${unit.pr} head \`${unit.head}\` merge \`${unit.merge}\``), `P3 completion lacks PR #${unit.pr} head or merge`);
  if (onMain) {
    check(git('show', '-s', '--format=%s', unit.merge).startsWith(`Merge pull request #${unit.pr} `), `PR #${unit.pr} differs from merge commit title`);
    check(git('rev-parse', `${unit.merge}^2`) === git('rev-parse', unit.head), `PR #${unit.pr} head differs from second merge parent`);
    git('merge-base', '--is-ancestor', unit.merge, 'e5e2b4e');
  }
}
check(completion.includes('P2 最终实现、验收与合入范围 `28d4fb2..db185f8`') && summary?.text.includes('`28d4fb2..db185f8`'), 'P2 final range must end at db185f8 in plan and summary');
check(p3Completion.includes('实现基线 `db185f8`') && p3Completion.includes('`db185f8..e5e2b4e`') && p3Summary?.text.includes('`db185f8..e5e2b4e`'), 'P3 baseline and final range must be db185f8..e5e2b4e in plan and summary');
if (onMain) {
  check(git('show', '-s', '--format=%s', 'db185f8').startsWith('Merge pull request #18 '), 'P2 final commit must match PR #18');
  check(git('rev-parse', 'db185f8^2') === git('rev-parse', '6886bfa'), 'P2 final commit must have the verified PR #18 head');
  check(git('rev-parse', '34b078e^1') === git('rev-parse', 'db185f8'), 'P3 baseline differs from first merge parent');
  const p3Merges = git('log', '--first-parent', '--format=%H', 'db185f8..e5e2b4e').split('\n');
  const p3Recorded = [...p3Units].reverse().map((unit) => git('rev-parse', unit.merge));
  check(p3Merges.join(',') === p3Recorded.join(','), `P3 range differs from five recorded Git merges (log ${p3Merges.join(',')}; docs ${p3Recorded.join(',')})`);
  git('merge-base', '--is-ancestor', '28d4fb2', 'db185f8');
}
const boxesIn = (section) => [...section.matchAll(/^- \[([ x])\] (.+)$/gm)].map((match) => ({ state: match[1], text: match[2] }));
const sectionOf = (text, heading, level) =>
  text.match(new RegExp(`^${'#'.repeat(level)} ${heading} [^\\n]*\\n([\\s\\S]*?)(?=^${'#'.repeat(level)} |^${'#'.repeat(level - 1)} |$(?![\\s\\S]))`, 'm'))?.[1] ?? '';
const evidenceTargets = (line, source, prefix) =>
  linksIn(line)
    .filter((link) => !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link))
    .map((link) => {
      const [file, fragment = ''] = link.split('#');
      return { file: path.resolve(path.dirname(source), decodeURIComponent(file)), fragment: decodeURIComponent(fragment) };
    })
    .filter((target) => target.file.startsWith(path.resolve(prefix) + path.sep));
const commitPattern = /`([0-9a-f]{7,40})`/g;
const commandPattern = /`(bash scripts\/verify\/[\w-]+\.sh)`/g;
const commitRefsIn = (body) => [...body.matchAll(commitPattern)].map((match) => match[1]);
const requireCommits = (commits, label) => {
  check(commits.length > 0, `${label}: evidence section lacks a Git commit`);
  for (const sha of commits) {
    const full = fullCommit(sha);
    check(
      full !== null && historicalCommits.has(full),
      `${label}: commit ${sha} ${full === null ? 'does not resolve' : 'must stay reachable from a ref, not only in the object database'}`,
    );
  }
  totals.commits += commits.length;
};
// Phase One evidence can reference gates retired from the working tree.
const phaseOneGateSnapshot = 'cd59230aa567e9c002c091fb26c2758e1c85faba';
const historicalGatePaths = historicalCommits.has(phaseOneGateSnapshot)
  ? new Set(git('ls-tree', '-r', '--name-only', phaseOneGateSnapshot, '--', 'scripts/verify').split('\n'))
  : new Set();
const commandsInBody = (body, label) => {
  const commands = [...body.matchAll(commandPattern)].map((match) => match[1]);
  check(commands.length > 0, `${label}: evidence section lacks a rerun command`);
  for (const command of commands) {
    totals.commands++;
    const path = command.slice(5);
    check(fs.existsSync(path) || historicalGatePaths.has(path), `${label}: missing command ${command}`);
  }
};
const evidenceIn = (body, label) => {
  requireCommits(commitRefsIn(body), label);
  commandsInBody(body, label);
};
const resolveEvidence = (line, label, source, prefix) => {
  const evidence = evidenceTargets(line, source, prefix);
  check(evidence.length > 0, `${label}: missing ${prefix} evidence`);
  const targets = [];
  for (const target of evidence) {
    totals.evidence++;
    const document = documents.get(target.file);
    check(Boolean(document), `${label}: missing evidence document ${target.file}`);
    check(Boolean(target.fragment) && Boolean(document?.sections.has(target.fragment)), `${label}: missing evidence section ${target.fragment}`);
    targets.push({ document, body: document?.sections.get(target.fragment) ?? '' });
  }
  return targets;
};
const checkP4aLine = (line, label, source) => {
  for (const { body } of resolveEvidence(line, label, source, 'docs/p4a')) evidenceIn(body, label);
};
// P4b 的五条交付行与 UI-P4b 的三条交付行必须指向 docs/p4b/summary.md 的真实小节，
// 且与 P4a 同级：每个被引用小节自己必须带可解析的 Git commit 与存在的重跑命令。
// 不设文档级 commit 兜底，一处无关提交不能替另一个交付小节作证；交叉引用的
// 补充小节（如安全边界）同样按本节核验，不因为它是附带引用就放宽。
const p4bEvidenceFile = path.resolve('docs/p4b/summary.md');
const checkP4bLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p4b');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p4bEvidenceFile), `${label}: missing docs/p4b/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P4c 与 P4b 同级：被引用的 docs/p4c/summary.md 小节必须自带可解析提交与存在的重跑命令。
const p4cEvidenceFile = path.resolve('docs/p4c/summary.md');
const checkP4cLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p4c');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p4cEvidenceFile), `${label}: missing docs/p4c/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P4d 与 P4c 同级：被引用的 docs/p4d/summary.md 小节必须自带可解析提交与存在的重跑命令。
const p4dEvidenceFile = path.resolve('docs/p4d/summary.md');
const checkP4dLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p4d');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p4dEvidenceFile), `${label}: missing docs/p4d/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P5a 与 P4d 同级：被引用的 docs/p5a/summary.md 小节必须自带可解析提交与存在的重跑命令。
const p5aEvidenceFile = path.resolve('docs/p5a/summary.md');
const checkP5aLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p5a');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p5aEvidenceFile), `${label}: missing docs/p5a/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P5b 与 P5a 同级：每行交付与 UI 演示都必须指向 docs/p5b/summary.md 的真实小节，
// 该小节自己带可解析提交与存在的重跑命令。AFK 期间的设计裁定不等于 Human 体验确认，
// 所以技术小节与 human-体验确认 分开核验，后者仍按确认记录模式检查。
const p5bEvidenceFile = path.resolve('docs/p5b/summary.md');
const checkP5bLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p5b');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p5bEvidenceFile), `${label}: missing docs/p5b/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P6a 与 P5b 同级，但 P6a 的章节结论把三份验收/加固报告留在编排目录（不进仓库），
// 所以这里只要求行内证据指向 docs/p6a/summary.md 的真实小节，小节自己带可解析提交与存在的重跑命令。
const p6aEvidenceFile = path.resolve('docs/p6a/summary.md');
const checkP6aLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p6a');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p6aEvidenceFile), `${label}: missing docs/p6a/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P6b 与 P6a 同一处置：行内证据必须指向 docs/p6b/summary.md 的真实小节，
// 小节自己带可解析提交与存在的重跑命令；编排目录的报告不进仓库，只能作为纯文本提及。
const p6bEvidenceFile = path.resolve('docs/p6b/summary.md');
const checkP6bLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p6b');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p6bEvidenceFile), `${label}: missing docs/p6b/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P6c 与 P6a/P6b 同一处置：行内证据必须指向 docs/p6c/summary.md 的真实小节。
const p6cEvidenceFile = path.resolve('docs/p6c/summary.md');
const checkP6cLine = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p6c');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p6cEvidenceFile), `${label}: missing docs/p6c/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P7 与 P6a/P6b/P6c 同一处置：行内证据必须指向 docs/p7/summary.md 的真实小节，
// 小节自己带可解析提交与存在的重跑命令。真机与 Human 确认没做，就不许把第 4 条勾上。
const p7EvidenceFile = path.resolve('docs/p7/summary.md');
const checkP7Line = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p7');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p7EvidenceFile), `${label}: missing docs/p7/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
// P8 与 P7 同一处置：行内证据必须指向 docs/p8/summary.md 的真实小节，那一节自己带可解析提交与
// 存在的重跑命令；缺席的交付不能靠别的提交充数。Human 确认只有落在
// docs/p8/summary.md#human-体验确认 里的确认记录才算数，计划里的勾选只是结果。
const p8EvidenceFile = path.resolve('docs/p8/summary.md');
const checkP8Line = (line, label, source) => {
  const targets = resolveEvidence(line, label, source, 'docs/p8');
  check(targets.some(({ document }) => document && path.resolve(document.file) === p8EvidenceFile), `${label}: missing docs/p8/summary.md evidence`);
  for (const { body } of targets) evidenceIn(body, label);
};
const functional = 'docs/archive/phase-one/development-plan-functional.md';
const p4 = sectionOf(plan, 'P4', 2);
const p4a = sectionOf(p4, 'P4a', 3);
const p4aBoxes = boxesIn(p4a);
check(p4aBoxes.length === 4, `P4a must contain four checkboxes, found ${p4aBoxes.length}`);
for (let i = 0; i < p4aBoxes.length; i++) {
  if (p4aBoxes[i].state === 'x') checkP4aLine(p4aBoxes[i].text, `P4a checkbox ${i + 1}`, functional);
}
const p4bBoxes = boxesIn(sectionOf(p4, 'P4b', 3));
check(p4bBoxes.length === 5, `P4b must contain five checkboxes, found ${p4bBoxes.length}`);
for (let i = 0; i < p4bBoxes.length; i++) {
  if (p4bBoxes[i].state === 'x') checkP4bLine(p4bBoxes[i].text, `P4b checkbox ${i + 1}`, functional);
}
const p4cBoxes = boxesIn(sectionOf(p4, 'P4c', 3));
check(p4cBoxes.length === 5, `P4c must contain five checkboxes, found ${p4cBoxes.length}`);
for (let i = 0; i < p4cBoxes.length; i++) {
  if (p4cBoxes[i].state === 'x') checkP4cLine(p4cBoxes[i].text, `P4c checkbox ${i + 1}`, functional);
}
const p4dBoxes = boxesIn(sectionOf(p4, 'P4d', 3));
check(p4dBoxes.length === 6, `P4d must contain six checkboxes, found ${p4dBoxes.length}`);
for (let i = 0; i < p4dBoxes.length; i++) {
  if (p4dBoxes[i].state === 'x') checkP4dLine(p4dBoxes[i].text, `P4d checkbox ${i + 1}`, functional);
}
const p5aBoxes = boxesIn(sectionOf(sectionOf(plan, 'P5', 2), 'P5a', 3));
check(p5aBoxes.length === 3, `P5a must contain three checkboxes, found ${p5aBoxes.length}`);
for (let i = 0; i < p5aBoxes.length; i++) {
  if (p5aBoxes[i].state === 'x') checkP5aLine(p5aBoxes[i].text, `P5a checkbox ${i + 1}`, functional);
}
const packagePlan = fs.readFileSync('docs/archive/phase-one/development-plan.md', 'utf8');
const integration = sectionOf(packagePlan, 'I-P4a', 3);
const integrationBoxes = boxesIn(integration);
check(integrationBoxes.length === 4, `I-P4a must contain four checkboxes, found ${integrationBoxes.length}`);
const integrationSummary = documents.get(path.resolve('docs/p4a/summary.md'));
const technicalBox = integrationBoxes[2];
if (technicalBox?.state === 'x') {
  const body = integrationSummary?.sections.get('技术验收证据') ?? '';
  check(Boolean(integrationSummary), 'I-P4a technical acceptance requires docs/p4a/summary.md');
  check(Boolean(body), 'I-P4a technical acceptance requires docs/p4a/summary.md#技术验收证据');
  evidenceIn(body, 'I-P4a technical acceptance');
}
const humanBox = integrationBoxes[3];
if (humanBox?.state === 'x') {
  const body = integrationSummary?.sections.get('human-体验确认') ?? '';
  check(Boolean(integrationSummary), 'I-P4a human acceptance requires docs/p4a/summary.md');
  check(Boolean(body), 'I-P4a human acceptance requires docs/p4a/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P4a human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P4a human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P4a human acceptance must not treat pending confirmation as confirmed');
}
const integrationP4b = sectionOf(packagePlan, 'I-P4b', 3);
const integrationP4bBoxes = boxesIn(integrationP4b);
check(integrationP4bBoxes.length === 4, `I-P4b must contain four checkboxes, found ${integrationP4bBoxes.length}`);
const p4bSummary = documents.get(path.resolve('docs/p4b/summary.md'));
const p4bTechnicalBox = integrationP4bBoxes[2];
if (p4bTechnicalBox?.state === 'x') {
  const body = p4bSummary?.sections.get('技术验收证据') ?? '';
  check(Boolean(p4bSummary), 'I-P4b technical acceptance requires docs/p4b/summary.md');
  check(Boolean(body), 'I-P4b technical acceptance requires docs/p4b/summary.md#技术验收证据');
  evidenceIn(body, 'I-P4b technical acceptance');
}
const p4bHumanBox = integrationP4bBoxes[3];
if (p4bHumanBox?.state === 'x') {
  const body = p4bSummary?.sections.get('human-体验确认') ?? '';
  check(Boolean(p4bSummary), 'I-P4b human acceptance requires docs/p4b/summary.md');
  check(Boolean(body), 'I-P4b human acceptance requires docs/p4b/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P4b human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P4b human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P4b human acceptance must not treat pending confirmation as confirmed');
}
const integrationP4c = sectionOf(packagePlan, 'I-P4c', 3);
const integrationP4cBoxes = boxesIn(integrationP4c);
check(integrationP4cBoxes.length === 4, `I-P4c must contain four checkboxes, found ${integrationP4cBoxes.length}`);
const p4cSummary = documents.get(path.resolve('docs/p4c/summary.md'));
const p4cTechnicalBox = integrationP4cBoxes[2];
if (p4cTechnicalBox?.state === 'x') {
  const body = p4cSummary?.sections.get('技术验收证据') ?? '';
  check(Boolean(p4cSummary), 'I-P4c technical acceptance requires docs/p4c/summary.md');
  check(Boolean(body), 'I-P4c technical acceptance requires docs/p4c/summary.md#技术验收证据');
  evidenceIn(body, 'I-P4c technical acceptance');
}
const p4cHumanBox = integrationP4cBoxes[3];
if (p4cHumanBox?.state === 'x') {
  const body = p4cSummary?.sections.get('human-体验确认') ?? '';
  check(Boolean(p4cSummary), 'I-P4c human acceptance requires docs/p4c/summary.md');
  check(Boolean(body), 'I-P4c human acceptance requires docs/p4c/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P4c human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P4c human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P4c human acceptance must not treat pending confirmation as confirmed');
}
const integrationP4d = sectionOf(packagePlan, 'I-P4d', 3);
const integrationP4dBoxes = boxesIn(integrationP4d);
check(integrationP4dBoxes.length === 4, `I-P4d must contain four checkboxes, found ${integrationP4dBoxes.length}`);
const p4dSummary = documents.get(path.resolve('docs/p4d/summary.md'));
const p4dTechnicalBox = integrationP4dBoxes[2];
if (p4dTechnicalBox?.state === 'x') {
  const body = p4dSummary?.sections.get('技术验收证据') ?? '';
  check(Boolean(p4dSummary), 'I-P4d technical acceptance requires docs/p4d/summary.md');
  check(Boolean(body), 'I-P4d technical acceptance requires docs/p4d/summary.md#技术验收证据');
  evidenceIn(body, 'I-P4d technical acceptance');
}
const p4dHumanBox = integrationP4dBoxes[3];
if (p4dHumanBox?.state === 'x') {
  const body = p4dSummary?.sections.get('human-体验确认') ?? '';
  check(Boolean(p4dSummary), 'I-P4d human acceptance requires docs/p4d/summary.md');
  check(Boolean(body), 'I-P4d human acceptance requires docs/p4d/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P4d human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P4d human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P4d human acceptance must not treat pending confirmation as confirmed');
}
const integrationP5aBoxes = boxesIn(sectionOf(packagePlan, 'I-P5a', 3));
check(integrationP5aBoxes.length === 4, `I-P5a must contain four checkboxes, found ${integrationP5aBoxes.length}`);
const p5aSummaryDoc = documents.get(path.resolve('docs/p5a/summary.md'));
const p5aTechnicalBox = integrationP5aBoxes[2];
if (p5aTechnicalBox?.state === 'x') {
  const body = p5aSummaryDoc?.sections.get('技术验收证据') ?? '';
  check(Boolean(p5aSummaryDoc), 'I-P5a technical acceptance requires docs/p5a/summary.md');
  check(Boolean(body), 'I-P5a technical acceptance requires docs/p5a/summary.md#技术验收证据');
  evidenceIn(body, 'I-P5a technical acceptance');
}
const p5aHumanBox = integrationP5aBoxes[3];
if (p5aHumanBox?.state === 'x') {
  const body = p5aSummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p5aSummaryDoc), 'I-P5a human acceptance requires docs/p5a/summary.md');
  check(Boolean(body), 'I-P5a human acceptance requires docs/p5a/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P5a human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P5a human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P5a human acceptance must not treat pending confirmation as confirmed');
}
const integrationP5bBoxes = boxesIn(sectionOf(packagePlan, 'I-P5b', 3));
check(integrationP5bBoxes.length === 4, `I-P5b must contain four checkboxes, found ${integrationP5bBoxes.length}`);
const p5bSummaryDoc = documents.get(path.resolve('docs/p5b/summary.md'));
const p5bTechnicalBox = integrationP5bBoxes[2];
if (p5bTechnicalBox?.state === 'x') {
  const body = p5bSummaryDoc?.sections.get('技术验收证据') ?? '';
  check(Boolean(p5bSummaryDoc), 'I-P5b technical acceptance requires docs/p5b/summary.md');
  check(Boolean(body), 'I-P5b technical acceptance requires docs/p5b/summary.md#技术验收证据');
  evidenceIn(body, 'I-P5b technical acceptance');
}
const p5bHumanBox = integrationP5bBoxes[3];
if (p5bHumanBox?.state === 'x') {
  const body = p5bSummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p5bSummaryDoc), 'I-P5b human acceptance requires docs/p5b/summary.md');
  check(Boolean(body), 'I-P5b human acceptance requires docs/p5b/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P5b human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P5b human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P5b human acceptance must not treat pending confirmation as confirmed');
}
const packagePlanPath = 'docs/archive/phase-one/development-plan.md';
const integrationP6aBoxes = boxesIn(sectionOf(packagePlan, 'I-P6a', 3));
check(integrationP6aBoxes.length === 4, `I-P6a must contain four checkboxes, found ${integrationP6aBoxes.length}`);
for (const [index, box] of integrationP6aBoxes.entries()) {
  if (index < 3 && box.state === 'x') checkP6aLine(box.text, `I-P6a checkbox ${index + 1}`, packagePlanPath);
}
const p6aSummaryDoc = documents.get(path.resolve('docs/p6a/summary.md'));
const p6aHumanBox = integrationP6aBoxes[3];
if (p6aHumanBox?.state === 'x') {
  const body = p6aSummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p6aSummaryDoc), 'I-P6a human acceptance requires docs/p6a/summary.md');
  check(Boolean(body), 'I-P6a human acceptance requires docs/p6a/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P6a human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P6a human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P6a human acceptance must not treat pending confirmation as confirmed');
}
const integrationP6bBoxes = boxesIn(sectionOf(packagePlan, 'I-P6b', 3));
check(integrationP6bBoxes.length === 4, `I-P6b must contain four checkboxes, found ${integrationP6bBoxes.length}`);
for (const [index, box] of integrationP6bBoxes.entries()) {
  if (index < 3 && box.state === 'x') checkP6bLine(box.text, `I-P6b checkbox ${index + 1}`, packagePlanPath);
}
const p6bSummaryDoc = documents.get(path.resolve('docs/p6b/summary.md'));
const p6bHumanBox = integrationP6bBoxes[3];
if (p6bHumanBox?.state === 'x') {
  const body = p6bSummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p6bSummaryDoc), 'I-P6b human acceptance requires docs/p6b/summary.md');
  check(Boolean(body), 'I-P6b human acceptance requires docs/p6b/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P6b human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P6b human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P6b human acceptance must not treat pending confirmation as confirmed');
}
const integrationP6cBoxes = boxesIn(sectionOf(packagePlan, 'I-P6c', 3));
check(integrationP6cBoxes.length === 4, `I-P6c must contain four checkboxes, found ${integrationP6cBoxes.length}`);
for (const [index, box] of integrationP6cBoxes.entries()) {
  if (index < 3 && box.state === 'x') checkP6cLine(box.text, `I-P6c checkbox ${index + 1}`, packagePlanPath);
}
const p6cSummaryDoc = documents.get(path.resolve('docs/p6c/summary.md'));
const p6cHumanBox = integrationP6cBoxes[3];
if (p6cHumanBox?.state === 'x') {
  const body = p6cSummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p6cSummaryDoc), 'I-P6c human acceptance requires docs/p6c/summary.md');
  check(Boolean(body), 'I-P6c human acceptance requires docs/p6c/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P6c human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P6c human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P6c human acceptance must not treat pending confirmation as confirmed');
}
const integrationP7Boxes = boxesIn(sectionOf(packagePlan, 'I-P7', 3));
check(integrationP7Boxes.length === 4, `I-P7 must contain four checkboxes, found ${integrationP7Boxes.length}`);
for (const [index, box] of integrationP7Boxes.entries()) {
  if (index < 3 && box.state === 'x') checkP7Line(box.text, `I-P7 checkbox ${index + 1}`, packagePlanPath);
}
const p7SummaryDoc = documents.get(path.resolve('docs/p7/summary.md'));
const p7HumanBox = integrationP7Boxes[3];
if (p7HumanBox?.state === 'x') {
  const body = p7SummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p7SummaryDoc), 'I-P7 human acceptance requires docs/p7/summary.md');
  check(Boolean(body), 'I-P7 human acceptance requires docs/p7/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P7 human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P7 human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P7 human acceptance must not treat pending confirmation as confirmed');
}
const integrationP8Boxes = boxesIn(sectionOf(packagePlan, 'I-P8', 3));
check(integrationP8Boxes.length === 4, `I-P8 must contain four checkboxes, found ${integrationP8Boxes.length}`);
for (const [index, box] of integrationP8Boxes.entries()) {
  if (index < 3 && box.state === 'x') checkP8Line(box.text, `I-P8 checkbox ${index + 1}`, packagePlanPath);
}
const p8SummaryDoc = documents.get(path.resolve('docs/p8/summary.md'));
const p8HumanBox = integrationP8Boxes[3];
if (p8HumanBox?.state === 'x') {
  const body = p8SummaryDoc?.sections.get('human-体验确认') ?? '';
  check(Boolean(p8SummaryDoc), 'I-P8 human acceptance requires docs/p8/summary.md');
  check(Boolean(body), 'I-P8 human acceptance requires docs/p8/summary.md#human-体验确认');
  const record = body.match(/^- 确认记录：Human 亲自体验确认通过，版本 `([0-9a-f]{7,40})`$/m)?.[1] ?? '';
  check(Boolean(record), 'I-P8 human acceptance requires an explicit confirmation record');
  check(Boolean(record) && commitExists(record), `I-P8 human acceptance version ${record || '(none)'} does not resolve`);
  check(!/^[-*]\s*待确认/m.test(body), 'I-P8 human acceptance must not treat pending confirmation as confirmed');
}
const uiPlan = fs.readFileSync('docs/archive/phase-one/development-plan-ui.md', 'utf8');
const uiP4bBoxes = boxesIn(sectionOf(uiPlan, 'UI-P4b', 2));
check(uiP4bBoxes.length === 3, `UI-P4b must contain three checkboxes, found ${uiP4bBoxes.length}`);
for (let i = 0; i < uiP4bBoxes.length; i++) {
  if (uiP4bBoxes[i].state === 'x') checkP4bLine(uiP4bBoxes[i].text, `UI-P4b checkbox ${i + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP4cBoxes = boxesIn(sectionOf(uiPlan, 'UI-P4c', 2));
check(uiP4cBoxes.length === 3, `UI-P4c must contain three checkboxes, found ${uiP4cBoxes.length}`);
for (let i = 0; i < uiP4cBoxes.length; i++) {
  if (uiP4cBoxes[i].state === 'x') checkP4cLine(uiP4cBoxes[i].text, `UI-P4c checkbox ${i + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP4dBoxes = boxesIn(sectionOf(uiPlan, 'UI-P4d', 2));
check(uiP4dBoxes.length === 3, `UI-P4d must contain three checkboxes, found ${uiP4dBoxes.length}`);
for (let i = 0; i < uiP4dBoxes.length; i++) {
  if (uiP4dBoxes[i].state === 'x') checkP4dLine(uiP4dBoxes[i].text, `UI-P4d checkbox ${i + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP5aBoxes = boxesIn(sectionOf(uiPlan, 'UI-P5a', 2));
check(uiP5aBoxes.length === 3, `UI-P5a must contain three checkboxes, found ${uiP5aBoxes.length}`);
for (let i = 0; i < uiP5aBoxes.length; i++) {
  if (uiP5aBoxes[i].state === 'x') checkP5aLine(uiP5aBoxes[i].text, `UI-P5a checkbox ${i + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP5bBoxes = boxesIn(sectionOf(uiPlan, 'UI-P5b', 2));
check(uiP5bBoxes.length === 4, `UI-P5b must contain four checkboxes, found ${uiP5bBoxes.length}`);
for (const [index, box] of uiP5bBoxes.entries()) {
  if (box.state === 'x') checkP5bLine(box.text, `UI-P5b checkbox ${index + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP6aBoxes = boxesIn(sectionOf(uiPlan, 'UI-P6a', 2));
check(uiP6aBoxes.length === 2, `UI-P6a must contain two checkboxes, found ${uiP6aBoxes.length}`);
for (const [index, box] of uiP6aBoxes.entries()) {
  if (box.state === 'x') checkP6aLine(box.text, `UI-P6a checkbox ${index + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP6bBoxes = boxesIn(sectionOf(uiPlan, 'UI-P6b', 2));
check(uiP6bBoxes.length === 2, `UI-P6b must contain two checkboxes, found ${uiP6bBoxes.length}`);
for (const [index, box] of uiP6bBoxes.entries()) {
  if (box.state === 'x') checkP6bLine(box.text, `UI-P6b checkbox ${index + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP6cBoxes = boxesIn(sectionOf(uiPlan, 'UI-P6c', 2));
check(uiP6cBoxes.length === 2, `UI-P6c must contain two checkboxes, found ${uiP6cBoxes.length}`);
for (const [index, box] of uiP6cBoxes.entries()) {
  if (box.state === 'x') checkP6cLine(box.text, `UI-P6c checkbox ${index + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const uiP7Boxes = boxesIn(sectionOf(uiPlan, 'UI-P7', 2));
check(uiP7Boxes.length === 5, `UI-P7 must contain five checkboxes, found ${uiP7Boxes.length}`);
check(uiP7Boxes[2]?.state === ' ', 'archived UI-P7 PWA installation must remain unchecked');
for (const [index, box] of uiP7Boxes.entries()) {
  if (box.state === 'x') checkP7Line(box.text, `UI-P7 checkbox ${index + 1}`, 'docs/archive/phase-one/development-plan-ui.md');
}
const r1Section = plan.match(/^## R1 [^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? '';
const r1Boxes = boxesIn(r1Section);
check(r1Boxes.length === 7, `R1 must contain seven checkboxes, found ${r1Boxes.length}`);
for (const [index, box] of r1Boxes.entries()) {
  const label = `R1 checkbox ${index + 1}`;
  if (box.state === 'x') {
    const targets = resolveEvidence(box.text, label, functional, 'docs/r1');
    for (const { body } of targets) evidenceIn(body, label);
  } else {
    check(box.state === ' ', `${label} must be checked or explicitly blank`);
  }
}
let futureCount = 0;
for (const stage of ['P5', 'P7', 'P8']) {
  const section = plan.match(new RegExp(`^## ${stage} [^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'))?.[1] ?? '';
  const futureBoxes = [...section.matchAll(/^- \[([^\]])\] /gm)];
  check(futureBoxes.length > 0, `${stage} checklist missing`);
  for (const box of futureBoxes) {
    if (stage === 'P5' && box[1] === 'x') continue;
    check(box[1] === ' ', `${stage} checkbox must remain unchecked: ${box[0]}`);
  }
  futureCount += futureBoxes.length;
}
const p6aBoxes = boxesIn(sectionOf(plan, 'P6a', 2));
check(p6aBoxes.length === 3, `P6a must contain three checkboxes, found ${p6aBoxes.length}`);
for (const [index, box] of p6aBoxes.entries()) {
  if (box.state === 'x') checkP6aLine(box.text, `P6a checkbox ${index + 1}`, functional);
}
const p6bBoxes = boxesIn(sectionOf(plan, 'P6b', 2));
check(p6bBoxes.length === 3, `P6b must contain three checkboxes, found ${p6bBoxes.length}`);
for (const [index, box] of p6bBoxes.entries()) {
  if (box.state === 'x') checkP6bLine(box.text, `P6b checkbox ${index + 1}`, functional);
}
const p6cBoxes = boxesIn(sectionOf(plan, 'P6c', 2));
check(p6cBoxes.length === 3, `P6c must contain three checkboxes, found ${p6cBoxes.length}`);
for (const [index, box] of p6cBoxes.entries()) {
  if (box.state === 'x') checkP6cLine(box.text, `P6c checkbox ${index + 1}`, functional);
}
const p5bBoxes = boxesIn(sectionOf(plan, 'P5b', 3));
check(p5bBoxes.length === 5, `P5b must contain five checkboxes, found ${p5bBoxes.length}`);
for (const [index, box] of p5bBoxes.entries()) {
  if (box.state === 'x') checkP5bLine(box.text, `P5b checkbox ${index + 1}`, functional);
}
if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL l-docs ${failures.length} checks failed`);
  process.exit(1);
}
console.log(`PASS six P2 checklist entries checked with document sections and commands; summary rows=${rows.length}`);
console.log(`PASS three P2 exit conditions and five unit mappings; evidence=${totals.evidence} commands=${totals.commands}`);
console.log(`PASS P2 source paths=${totals.paths}; docs internal links and anchors verified by f-docs`);
console.log(`PASS P2 completion PR #10 to #14 match Git merge titles and head parents; commit references=${totals.commits}`);
console.log('PASS archived P2 stage status and historical next-task entry retain their P4/P3 evidence');
console.log('PASS P3 seven checkboxes and summary states match: six checked, checkbox 2 unchecked with partial delivery');
console.log('PASS P3 summary, acceptance, stage status and completion record; PR #19 to #22 match Git titles and second parents');
console.log('PASS P2 final range 28d4fb2..db185f8 and P3 range db185f8..e5e2b4e match Git baselines and merges');
console.log(`PASS P4a accepts evidence-linked commits and commands; unchecked=${p4aBoxes.filter((box) => box.state !== 'x').length}`);
console.log(`PASS P4b and UI-P4b accept checked rows with resolvable evidence; functional checked=${p4bBoxes.filter((box) => box.state === 'x').length} ui checked=${uiP4bBoxes.filter((box) => box.state === 'x').length} integration checked=${integrationP4bBoxes.filter((box) => box.state === 'x').length}`);
console.log(`PASS P4c and UI-P4c accept checked rows with resolvable evidence; functional checked=${p4cBoxes.filter((box) => box.state === 'x').length} ui checked=${uiP4cBoxes.filter((box) => box.state === 'x').length} integration checked=${integrationP4cBoxes.filter((box) => box.state === 'x').length}`);
console.log(`PASS P4d and UI-P4d accept checked rows with resolvable evidence; functional checked=${p4dBoxes.filter((box) => box.state === 'x').length} ui checked=${uiP4dBoxes.filter((box) => box.state === 'x').length} integration checked=${integrationP4dBoxes.filter((box) => box.state === 'x').length}`);
console.log(`PASS I-P6a/I-P6b/I-P6c accept evidence-linked rows while their human confirmations stay unchecked=${integrationP6aBoxes.filter((box) => box.state !== 'x').length}/${integrationP6bBoxes.filter((box) => box.state !== 'x').length}/${integrationP6cBoxes.filter((box) => box.state !== 'x').length}; I-P7/UI-P7/I-P8 accept evidence-linked rows with resolvable human confirmations`);
console.log(`PASS P6a accepts evidence-linked rows; functional P5/P7/P8 rows stay unchecked=${futureCount} (delivery is recorded in the package plan: P5a, P5b and P6a validated above)`);
console.log(`PASS R1 checked rows carry docs/r1 evidence with commits and rerun commands; checked=${r1Boxes.filter((box) => box.state === 'x').length}`);
console.log(`PASS external HTTP links declared only, no network requests; P2 links=${totals.external}`);
console.log('PASS l-docs all checks passed');
NODE
