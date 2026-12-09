// The user's language (D162): what Jérôme writes to the user (notifications, Telegram, the decision requests the
// lead agent opens) is in it; files, digest and docs stay in English. It is, in order: JEROME_LANGUAGE, the one set
// with `jerome language <code>` (~/.config/jerome/preferences.json), the system's (macOS's first preferred language,
// LANG elsewhere), English. A language Jérôme has no texts for falls back to English.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const LANGUAGES = { en: 'English', it: 'Italiano' };
// The names the lead agent's prompt, in English, gives them.
const ENGLISH_NAMES = { en: 'English', it: 'Italian' };
export const englishName = (code) => ENGLISH_NAMES[code] ?? 'English';

// The lead agent's line on the user's language, for its prompt: null in English.
export function leadLanguageLine(code = lang()) {
  return code === 'en' ? null : `Write decision requests (question, options, recommendation) in ${ENGLISH_NAMES[code]}, the user's language; files, commits and the digest stay in English.`;
}

function preferencesPath(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'jerome', 'preferences.json');
}

function readPreferences(env) {
  try {
    return JSON.parse(readFileSync(preferencesPath(env), 'utf8'));
  } catch {
    return {};
  }
}

// The system's language, as a two-letter code, or null.
export function systemLanguage(env = process.env) {
  if (process.platform === 'darwin') {
    const r = spawnSync('defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 3000 });
    const first = r.status === 0 ? r.stdout.match(/"?([a-z]{2,3})[-_"\n]/i) : null;
    if (first) return first[1].toLowerCase();
  }
  const lang = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  const m = lang.match(/^([a-z]{2,3})(?:[_.-]|$)/i);
  return m && !/^(c|posix)$/i.test(m[1]) ? m[1].toLowerCase() : null;
}

// { code, source }: the language used, and where it came from.
export function userLanguage(env = process.env) {
  const pick = (code, source) => (code && LANGUAGES[code] ? { code, source } : null);
  return pick(env.JEROME_LANGUAGE, 'JEROME_LANGUAGE')
    ?? pick(readPreferences(env).language, 'jerome language')
    ?? pick(systemLanguage(env), 'system')
    ?? { code: 'en', source: 'default' };
}

export const lang = (env = process.env) => userLanguage(env).code;

export function setLanguage(code, env = process.env) {
  const path = preferencesPath(env);
  mkdirSync(dirname(path), { recursive: true });
  const prefs = readPreferences(env);
  if (code) prefs.language = code;
  else delete prefs.language;
  writeFileSync(path, `${JSON.stringify(prefs, null, 2)}\n`);
}

// `jerome language [code|auto]`.
export async function language(code = null, { env = process.env } = {}) {
  if (code === null) {
    const u = userLanguage(env);
    const from = { 'jerome language': 'set with `jerome language`', system: 'the system\'s', JEROME_LANGUAGE: 'from JEROME_LANGUAGE', default: 'the default' };
    console.log(`${u.code} (${LANGUAGES[u.code]}), ${from[u.source]}. Available: ${Object.keys(LANGUAGES).join(', ')}; \`jerome language auto\` follows the system.`);
    return 0;
  }
  const wanted = code.toLowerCase();
  if (wanted !== 'auto' && !LANGUAGES[wanted]) {
    console.error(`Jérôme has no texts in "${code}" yet: ${Object.entries(LANGUAGES).map(([k, v]) => `${k} (${v})`).join(', ')}, or auto.`);
    return 2;
  }
  setLanguage(wanted === 'auto' ? null : wanted, env);
  const u = userLanguage(env);
  console.log(`✓ Jérôme writes to you in ${LANGUAGES[u.code]}: notifications, Telegram and the decision requests of the next runs.`);
  return 0;
}

// The texts, by language. A function takes the values it needs; a missing key in a language falls back to English.
const TEXTS = {
  en: {
    'block.untrusted': 'Claude Code does not trust the project\'s folder yet, so it cannot work there. Trust it from here, or open `claude` in the folder once and accept.',
    'block.provisional': 'The briefing is not finished. Open a session in the project and confirm it.',
    'block.nogit': 'The project has no first commit yet. Make one, and it starts by itself.',
    'block.yours': ({ files }) => `There are changes of yours not committed (${files}). Commit or discard them, and it starts by itself.`,
    'block.branch': ({ branch }) => `The folder is on the branch ${branch}, not the main one. Switch back, and it starts by itself.`,
    'block.detached': 'The repository is on no branch (a detached HEAD). Switch back to the main branch.',
    'block.operation': ({ op }) => `A git ${op} was left half done. Finish it or abort it.`,
    'block.doctor': 'Jérôme\'s setup in the project is broken and it could not repair it by itself. Try again now.',
    'block.slot': 'A scheduled time no longer exists. Update the schedule from here.',
    'block.commit': 'Jérôme could not commit its own files. Try again now.',
    'block.denied': ({ tools }) => `It needed something its runs may not use (${tools}). Allow it for this project, or let it skip that.`,
    'block.triage': 'The quick check before each run keeps failing. Try again now.',
    'block.cap': 'It keeps stopping at its budget on the same work: the task may be too big. Give it twice the budget for one run, or let it skip that work.',
    'block.duration': 'Its runs keep reaching their maximum duration. Try again now, or let it skip that work.',
    'block.lost': 'Its runs end without finishing, as when the Mac sleeps or restarts in the middle. Try again now.',
    'block.missed': 'Its scheduled runs do not start, as when the Mac is off or asleep. Try again now, and check that the Mac stays on.',
    'block.endcheck': 'It cannot finish its work cleanly: the last runs left it half done. Try again now, or let it skip that work.',
    'block.service': 'Claude did not answer: an error on Anthropic\'s side or on the way to it, not the project\'s. If it lasts for hours, check that this Mac is online, then try again now.',
    'block.login': 'Claude Code is no longer signed in on this Mac. On the Mac, open `claude` in a terminal and type /login, then try again now.',
    'snag.wait': 'Nothing to do for now: it tries again by itself, and tells you if it keeps happening.',
    'block.other': 'Its runs keep stopping. Try again now, or let it skip that work.',
    'action.commit': 'Commit them',
    'action.stash': 'Set them aside',
    'action.budget': 'Twice the budget, one run',
    'action.skip': 'Skip it, go on',
    'action.did': 'Done, I did it',
    'action.allow': 'Allow it for this project',
    'action.trust': 'Trust this folder',
    'action.install': 'Update the schedule',
    'acted.install': 'Schedule updated.',
    'acted.trust': 'The folder is trusted in Claude Code. A run starts now.',
    'acted.allow': ({ rules }) => `Allowed for this project: ${rules}. A run starts now.`,
    'acted.noallow': 'Nothing to allow here: those commands are refused on purpose. Let it skip that work.',
    'action.main': 'Back to the main branch',
    'action.retry': 'Try again now',
    'acted.commit': ({ files }) => `Committed (${files}). The next run starts from there.`,
    'acted.stash': ({ files }) => `Set aside (${files}): \`git stash list\` in the project finds them. The next run starts clean.`,
    'acted.budget': 'A run with twice the budget starts now.',
    'acted.skip': 'Done: the next run leaves that work and takes another.',
    'acted.did': 'Noted: the next run goes on from there.',
    'acted.main': ({ branch }) => `Back on ${branch}; the work stays on its own branch.`,
    'push.ask': ({ count, branch, subjects, after, why }) => `${why ? `⚡ The lead agent asks for the push sooner than usual: ${why}\n\n` : ''}${count} ${after ? 'new ' : ''}${count === 1 ? 'commit' : 'commits'} on ${branch} ${after ? `since the push ${after.day ? `of ${after.day} at` : 'at'} ${after.time}` : 'not pushed yet'}:\n${subjects}\n\nShall I push ${branch}? The push may start a deploy.`,
    'push.go': ({ branch }) => `Push ${branch}`,
    'push.no': 'Not now',
    'push.done': ({ count, branch }) => `Pushed: ${branch}, ${count} ${count === 1 ? 'commit' : 'commits'}.`,
    'push.of': ({ branch, repo }) => `${branch} of ${repo}`,
    'push.later': ({ branch }) => `Not pushed. I ask again with new commits on ${branch}, in 4 hours at the soonest, sooner only for a milestone or a bug users see.`,
    'push.nothing': ({ branch }) => `${branch} is pushed already.`,
    'push.moved': ({ branch }) => `${branch} has changed since I asked: I ask again at once with its new commits.`,
    'push.failed': ({ branch, error }) => `The push of ${branch} failed: ${error}`,
    'push.locked': 'The push is locked for this project: unlock it at the Mac with jerome rules unlock push.',
    'push.noRemote': 'The main branch has no remote branch to push to.',
    'acted.retry': 'A run starts now.',
    'acted.gone': 'That block is already closed: nothing to do.',
    'acted.busy': 'A run is going on: try again when it ends.',
    'acted.dirty': 'There are uncommitted changes: commit them or set them aside first.',
    'acted.nothing': 'Nothing was left to commit: the block is closed.',
    'acted.failed': ({ error }) => `It did not work: ${error}`,
    'block.since': ({ time, runs }) => `Stuck for ${time}, ${runs} ${runs === 1 ? 'run' : 'runs'} lost.`,
    'block.sinceMixed': ({ time, runs, failed, skipped }) => `Stuck for ${time}: ${runs} ${runs === 1 ? 'run' : 'runs'} ${failed ? 'failed' : 'lost'}, ${skipped}.`,
    'skip.session': ({ n }) => `${n} skipped because you were in a session`,
    'skip.quota': ({ n }) => `${n} skipped for the quota`,
    'skip.locked': ({ n }) => `${n} skipped because another one was running`,
    'skip.waiting': ({ n }) => `${n} skipped waiting for your answer`,
    'block.held': 'The latest runs were skipped on purpose, so there is nothing to try again now: it starts by itself, and if the problem comes back I will tell you.',
    'block.held.triage': 'The quick check before each run failed; the latest runs were skipped on purpose, so there is nothing to try again now: the next one checks again by itself.',
    'time.days': ({ n }) => `${n} days`,
    'time.hours': ({ n }) => `${n} h`,
    'time.short': 'less than an hour',
    'request.notice': ({ id, question }) => `Decision request R${id}: ${question}`,
    'capped.question': ({ task, cap, twice }) => `The work "${task}" stopped ${twice ? 'twice ' : ''}at ${cap} before it was done${twice ? ', the second time going on from the first' : ''}. I will not try it again until you say how to go on.`,
    'capped.tokens': ({ n }) => `the cap of ${n} tokens`,
    'capped.turns': ({ n }) => `the cap of ${n} turns`,
    'capped.options': 'Split it into smaller steps and try again / Try it again as it is / Drop it',
    'capped.recommendation': 'Split it into smaller steps and try again',
    'request.options': 'Options',
    'request.recommended': 'Recommended',
    'request.how': 'Tap an option, or reply to this message with your answer.',
    'request.howReply': 'Reply to this message with your answer.',
    'request.answered': ({ project, id, text }) => `${project}: R${id} answered: ${text}`,
    'request.failed': ({ project, id, error }) => `${project}: R${id} could not be answered: ${error}`,
    'request.gone': ({ project, id }) => `${project}: R${id} is not there any more.`,
    'request.closed': ({ project, id, status }) => `${project}: R${id} is already ${status}; nothing changed.`,
    'note.which': 'Which project is this note for?',
    'note.for': ({ project }) => `Note for ${project}.`,
    'note.savedAsk': ({ project, id }) => `📝 ${project}: note N${id} saved. Is it urgent?`,
    'note.urgentButton': '⚡ Urgent',
    'note.closed': ({ project, id }) => `${project}: note N${id} is closed already, so it was not made urgent.`,
    'order.urgent': ({ project, id }) => `${project}: note N${id} is urgent: a run starts as soon as it can and takes it first.`,
    'order.urgentGone': ({ project }) => `${project}: that note is closed already, or never came, so it was not made urgent.`,
    'dbot.noteSaved': ({ project }) => `📝 Note for ${project}. Is it urgent?`,
    'note.urgent': ({ project, id }) => `${project}: urgent note N${id} saved. A run starts as soon as it can, past the paces and the reserve, and takes it first.`,
    'waiting.told': ({ items }) => `⏸ Stopped: it waits for you.\n${items.map((x) => `• ${x}`).join('\n')}\nUntil then it does what it can without you. Reply to this message to leave it a note.`,
    'waiting.title': 'Waits for you',
    'note.expired': 'That note is no longer waiting: send it again.',
    'note.unknown': ({ name, list }) => `There is no project called ${name} on this machine: ${list}.`,
    'note.none': 'There is no Jérôme project on this machine.',
    'note.nodb': ({ project }) => `${project}: the project database is missing, so the note was not saved.`,
    'note.saved': ({ project, id }) => `${project}: note N${id} saved. The next heartbeat's triage reads it, and so does your next session.`,
    'order.lapsed': 'Not done: it was sent from the dashboard more than 10 minutes ago. Send it again if it still holds.',
    'order.noProject': 'Not done: that project is not on this Mac any more.',
    'order.bad': 'Not done: the order is not one Jérôme knows.',
    'order.noted': ({ project, id }) => `${project}: note N${id} saved. The next heartbeat's triage reads it, and so does your next session.`,
    'order.notedUrgent': ({ project, id }) => `${project}: urgent note N${id} saved. A run starts as soon as it can, past the paces and the reserve, and takes it first.`,
    'order.echoAnswer': ({ id, text }) => `📋 From the Director's dashboard: R${id} answered: ${text}`,
    'order.echoNote': ({ id, text }) => `📋 From the Director's dashboard: note N${id}: ${text}`,
    'order.echoAction': ({ action, text }) => `📋 From the Director's dashboard: ${action}. ${text}`,
    'order.echoPush': ({ text }) => `📋 From the Director's dashboard: ${text}`,
    'order.echoLock': ({ text }) => `📋 From the Director's dashboard: ${text}`,
    'order.notYou': 'Not you? On the server: jerome director dashboard --new-token',
    'order.wasYou': 'Was it you?',
    'order.me': 'Yes, it was me',
    'order.notMe': 'No, it was not me',
    'push.yes': 'Push',
    'rules.lock': 'Lock again',
    'rules.lockOne': ({ group }) => `lock ${group} again`,
    'rules.unlocked': 'Unlocked here',
    'rules.locked': ({ group }) => `${group} locked again: the lead agent cannot use it any more.`,
    'group.push': 'push (Jérôme asks you, then pushes)',
    'group.gh-merge': 'merging pull requests',
    'group.gh-release': 'GitHub releases',
    'group.publish': 'publishing packages',
    'group.docker-push': 'pushing Docker images',
    'group.deploy-vercel': 'deploying on Vercel',
    'group.deploy-netlify': 'deploying on Netlify',
    'group.deploy-firebase': 'deploying on Firebase',
    'group.deploy-fly': 'deploying on Fly.io',
    'group.deploy-cloudflare': 'deploying on Cloudflare',
    'group.email': 'sending email',
    'bot.help': 'I am Jérôme\'s bridge on this machine.\n• Reply to a decision request, or tap an option, to answer it.\n• Reply to any other message of a project, or start with #project, to leave that project a note; the next heartbeat reads it.\n• /status: what waits for you, in every project.\nI run nothing else.',
    'bot.unknown': 'I only know /status and /help.',
    'bot.connected': 'Jérôme is connected on this machine. You will get here what waits for you, from every project.',
    'bot.test': 'Jérôme: test message from this machine.',
    // The bot on the Director (D155, D202): one for every Mac's projects.
    'dbot.help': 'I am Jérôme on the Director, for the projects of every Mac.\n• Reply to a decision request, or tap an option, to answer it.\n• Reply to any other message of a project, or start with #project, to leave that project a note; its next heartbeat reads it.\n• /status: what waits for you, in every project.\n• /note: the latest notes the runs wrote, to read here.\nWhat you send reaches its Mac within a minute, and I write again only if it did not go through. I run nothing else.',
    'dbot.connected': 'Jérôme is connected on the Director. You will get here what waits for you, from every project of every Mac.',
    'dbot.test': 'Jérôme: test message from the Director.',
    'dbot.sent': ({ project, machine }) => `${project}: sent to ${machine}, which does it within a minute.`,
    'dbot.noteUrgent': ({ project }) => `Urgent note for ${project}: its run starts within a couple of minutes, past the paces and the reserve, unless the 5-hour cap holds it.`,
    'dbot.refused': ({ project, error }) => `${project}: ${error}.`,
    'dbot.old': 'That message is from before Telegram moved onto the Director: /status shows what waits now.',
    'dbot.unknown': ({ name, list }) => `There is no project called ${name}: ${list}.`,
    'dbot.none': 'No project has reached the Director yet.',
    'dbot.notes': 'The latest notes the runs wrote: tap one to read it.',
    'dbot.noNotes': 'No note yet: a run\'s note shows here once its Mac has sent it, with the line of the board that names it.',
    'dbot.noteGone': 'That note is no longer on the Director: /note lists those it has.',
    'dbot.noteMore': 'The rest of the note is in the dashboard.',
    'dbot.lapsed': ({ project }) => `${project}: its Mac did not take it within 10 minutes, so nothing was done. Is the Mac on?`,
    'dbot.newToken': ({ address }) => `🔒 The dashboard has a new token: the address used until now no longer opens it, on any device. The new one:\n${address}\nIt was already done, though: see what changed in that project.`,
    'dbot.noToken': 'The dashboard is not set up on this Director, so there is no token to change.',
    'status.noanswer': 'jerome projects did not answer.',
    'status.nothing': ({ n }) => `Nothing waits for you in ${n} ${n === 1 ? 'project' : 'projects'}: everything else goes on by itself.`,
    'status.request': ({ id, question }) => `❓ R${id} ${question}`,
    'status.quota': ({ seven, five }) => `Quota: week ${seven}%${five !== null ? `, 5 hours ${five}%` : ''}.`,
    'quota.burn': ({ rise, from, to, pace }) => `The weekly quota is running fast: +${rise} points in the last 24 hours (from ${from}% to ${to}%), against about ${pace} a day to keep pace.`,
    'quota.out': ({ day }) => ` At this speed it runs out ${day}, before the reset.`,
    'quota.reset': ({ day }) => ` The reset is ${day}.`,
  },
  it: {
    'block.untrusted': 'Claude Code non si fida ancora della cartella del progetto, quindi lì non può lavorare. Fidati da qui, o apri `claude` nella cartella una volta e accetta.',
    'block.provisional': 'Il briefing non è finito. Apri una sessione nel progetto e confermalo.',
    'block.nogit': 'Il progetto non ha ancora un primo commit. Fallo tu, e riparte da solo.',
    'block.yours': ({ files }) => `Ci sono modifiche tue non salvate (${files}). Fai il commit o scartale, e riparte da solo.`,
    'block.branch': ({ branch }) => `La cartella è sul ramo ${branch}, non su quello principale. Torna sul principale, e riparte da solo.`,
    'block.detached': 'Il repository non è su nessun ramo (detached HEAD). Torna sul ramo principale.',
    'block.operation': ({ op }) => `Un ${op} di git è rimasto a metà. Finiscilo o annullalo.`,
    'block.doctor': 'L\'installazione di Jérôme nel progetto è rotta e non è riuscito a ripararla da solo. Riprova adesso.',
    'block.slot': 'Un orario programmato non esiste più. Aggiorna gli orari da qui.',
    'block.commit': 'Jérôme non è riuscito a fare il commit dei suoi file. Riprova adesso.',
    'block.denied': ({ tools }) => `Gli serviva qualcosa che le sue run non possono usare (${tools}). Permettilo a questo progetto, o fallo saltare.`,
    'block.triage': 'Il controllo veloce prima di ogni run continua a fallire. Riprova adesso.',
    'block.cap': 'Si ferma sempre al suo budget sullo stesso lavoro: forse il compito è troppo grande. Dagli il budget doppio per una run, o fagli saltare quel lavoro.',
    'block.duration': 'Le sue run arrivano sempre alla durata massima. Riprova adesso, o fagli saltare quel lavoro.',
    'block.lost': 'Le sue run finiscono senza chiudersi, come quando il Mac va in stop o si riavvia a metà. Riprova adesso.',
    'block.missed': 'Le run programmate non partono, come quando il Mac è spento o in stop. Riprova adesso, e controlla che il Mac resti acceso.',
    'block.endcheck': 'Non riesce a chiudere il lavoro in modo pulito: le ultime run l\'hanno lasciato a metà. Riprova adesso, o fagli saltare quel lavoro.',
    'block.service': 'Claude non ha risposto: un errore dalla parte di Anthropic o della rete, non del progetto. Se dura da ore, controlla che il Mac sia collegato a internet, poi riprova adesso.',
    'block.login': 'Claude Code non è più collegato al tuo account su questo Mac. Sul Mac apri `claude` in un terminale e scrivi /login, poi riprova adesso.',
    'snag.wait': 'Per ora non devi fare niente: riprova da solo, e se si ripete te lo dico.',
    'block.other': 'Le sue run continuano a fermarsi. Riprova adesso, o fagli saltare quel lavoro.',
    'action.commit': 'Fai il commit',
    'action.stash': 'Mettile da parte',
    'action.budget': 'Budget doppio, una run',
    'action.skip': 'Salta e vai avanti',
    'action.did': "Fatto, l'ho fatto io",
    'action.allow': 'Permettilo a questo progetto',
    'action.trust': 'Fidati di questa cartella',
    'action.install': 'Aggiorna gli orari',
    'acted.install': 'Orari aggiornati.',
    'acted.trust': 'Cartella segnata come fidata in Claude Code. Parte adesso una run.',
    'acted.allow': ({ rules }) => `Permesso a questo progetto: ${rules}. Parte adesso una run.`,
    'acted.noallow': 'Qui non c\'è niente da permettere: quei comandi sono vietati apposta. Fagli saltare quel lavoro.',
    'action.main': 'Torna sul branch principale',
    'action.retry': 'Riprova adesso',
    'acted.commit': ({ files }) => `Commit fatto (${files}). La prossima run parte da lì.`,
    'acted.stash': ({ files }) => `Messe da parte (${files}): le ritrovi con \`git stash list\` nel progetto. La prossima run parte pulita.`,
    'acted.budget': 'Parte adesso una run con il budget doppio.',
    'acted.skip': 'Fatto: la prossima run lascia quel lavoro e ne prende un altro.',
    'acted.did': 'Segnato: la prossima run va avanti da lì.',
    'acted.main': ({ branch }) => `Di nuovo su ${branch}; il lavoro resta sul suo branch.`,
    'push.ask': ({ count, branch, subjects, after, why }) => `${why ? `⚡ Il lead chiede il push prima del solito: ${why}\n\n` : ''}${count} commit ${after ? `${count === 1 ? 'nuovo' : 'nuovi'} su ${branch}, dopo il push ${after.day ? `del ${after.day} alle` : 'delle'} ${after.time}` : `su ${branch} non ancora ${count === 1 ? 'pushato' : 'pushati'}`}:\n${subjects}\n\nFaccio il push di ${branch}? Il push può far partire il deploy.`,
    'push.go': ({ branch }) => `Push di ${branch}`,
    'push.no': 'Non ora',
    'push.done': ({ count, branch }) => `Push fatto: ${branch}, ${count} commit.`,
    'push.of': ({ branch, repo }) => `${branch} di ${repo}`,
    'push.later': ({ branch }) => `Niente push. Te lo richiedo con i commit nuovi su ${branch}, tra 4 ore al più presto, prima solo per un traguardo o un bug che gli utenti vedono.`,
    'push.nothing': ({ branch }) => `${branch} è già pushato.`,
    'push.moved': ({ branch }) => `${branch} è cambiato da quando te l'ho chiesto: te lo richiedo subito con i commit nuovi.`,
    'push.failed': ({ branch, error }) => `Il push di ${branch} non è riuscito: ${error}`,
    'push.locked': 'Il push è bloccato per questo progetto: sbloccalo dal Mac con jerome rules unlock push.',
    'push.noRemote': 'Il branch principale non ha un branch remoto su cui fare il push.',
    'acted.retry': 'Parte adesso una run.',
    'acted.gone': 'Quel blocco è già chiuso: non c\'è niente da fare.',
    'acted.busy': 'C\'è una run in corso: riprova quando finisce.',
    'acted.dirty': 'Ci sono modifiche non salvate: prima fai il commit o mettile da parte.',
    'acted.nothing': 'Non restava niente da salvare: il blocco è chiuso.',
    'acted.failed': ({ error }) => `Non ha funzionato: ${error}`,
    'block.since': ({ time, runs }) => `Fermo da ${time}, ${runs} ${runs === 1 ? 'run persa' : 'run perse'}.`,
    'block.sinceMixed': ({ time, runs, failed, skipped }) => `Fermo da ${time}: ${runs} ${failed ? (runs === 1 ? 'fallita' : 'fallite') : (runs === 1 ? 'persa' : 'perse')}, ${skipped}.`,
    'skip.session': ({ n }) => `${n} ${n === 1 ? 'saltata' : 'saltate'} perché eri in sessione`,
    'skip.quota': ({ n }) => `${n} ${n === 1 ? 'saltata' : 'saltate'} per la quota`,
    'skip.locked': ({ n }) => `${n} ${n === 1 ? 'saltata' : 'saltate'} perché ne girava già un'altra`,
    'skip.waiting': ({ n }) => `${n} ${n === 1 ? 'saltata' : 'saltate'} in attesa di una tua risposta`,
    'block.held': 'Le ultime run sono saltate apposta, quindi adesso non c\'è niente da riprovare: riparte da sola, e se il problema si ripete te lo dico.',
    'block.held.triage': 'Il controllo veloce prima delle run è fallito; le ultime run invece sono saltate apposta, quindi adesso non c\'è niente da riprovare: alla prossima ricontrolla da sola.',
    'time.days': ({ n }) => `${n} giorni`,
    'time.hours': ({ n }) => (n === 1 ? 'un\'ora' : `${n} ore`),
    'time.short': 'meno di un\'ora',
    'request.notice': ({ id, question }) => `Domanda R${id}: ${question}`,
    'capped.question': ({ task, cap, twice }) => `Il lavoro "${task}" si è fermato ${twice ? 'due volte ' : ''}al ${cap} prima di finire${twice ? ', la seconda ripartendo dalla prima' : ''}. Non lo riprovo finché non mi dici come andare avanti.`,
    'capped.tokens': ({ n }) => `tetto di ${n} token`,
    'capped.turns': ({ n }) => `tetto di ${n} turni`,
    'capped.options': 'Dividilo in passi più piccoli e riprova / Riprova così com\'è / Lascialo perdere',
    'capped.recommendation': 'Dividilo in passi più piccoli e riprova',
    'request.options': 'Opzioni',
    'request.recommended': 'Consiglio',
    'request.how': 'Tocca un\'opzione, o rispondi a questo messaggio.',
    'request.howReply': 'Rispondi a questo messaggio.',
    'request.answered': ({ project, id, text }) => `${project}: R${id} risposta: ${text}`,
    'request.failed': ({ project, id, error }) => `${project}: non sono riuscito a rispondere a R${id}: ${error}`,
    'request.gone': ({ project, id }) => `${project}: R${id} non c'è più.`,
    'request.closed': ({ project, id }) => `${project}: R${id} è già chiusa; non ho cambiato niente.`,
    'note.which': 'Per quale progetto è questa nota?',
    'note.for': ({ project }) => `Nota per ${project}.`,
    'note.savedAsk': ({ project, id }) => `📝 ${project}: nota N${id} salvata. È urgente?`,
    'note.urgentButton': '⚡ Urgente',
    'note.closed': ({ project, id }) => `${project}: la nota N${id} è già chiusa, quindi non è diventata urgente.`,
    'order.urgent': ({ project, id }) => `${project}: la nota N${id} è urgente: una run parte appena può e la prende per prima.`,
    'order.urgentGone': ({ project }) => `${project}: quella nota è già chiusa, o non è mai arrivata, quindi non è diventata urgente.`,
    'dbot.noteSaved': ({ project }) => `📝 Nota per ${project}. È urgente?`,
    'note.urgent': ({ project, id }) => `${project}: nota urgente N${id} salvata. Una run parte appena può, oltre i ritmi e la riserva, e la prende per prima.`,
    'waiting.told': ({ items }) => `⏸ Fermo: aspetta te.\n${items.map((x) => `• ${x}`).join('\n')}\nIntanto fa quello che può senza di te. Rispondi a questo messaggio per lasciargli una nota.`,
    'waiting.title': 'Aspetta te',
    'note.expired': 'Quella nota non è più in attesa: mandala di nuovo.',
    'note.unknown': ({ name, list }) => `Su questo Mac non c'è un progetto ${name}: ${list}.`,
    'note.none': 'Su questo Mac non c\'è nessun progetto Jérôme.',
    'note.nodb': ({ project }) => `${project}: manca il database del progetto, quindi la nota non è stata salvata.`,
    'note.saved': ({ project, id }) => `${project}: nota N${id} salvata. La legge il prossimo heartbeat, e anche la tua prossima sessione.`,
    'order.lapsed': 'Non fatto: è partito dalla dashboard più di 10 minuti fa. Rimandalo se vale ancora.',
    'order.noProject': 'Non fatto: quel progetto non è più su questo Mac.',
    'order.bad': 'Non fatto: non è un ordine che Jérôme conosce.',
    'order.noted': ({ project, id }) => `${project}: nota N${id} salvata. La legge la prossima run, e la tua prossima sessione.`,
    'order.notedUrgent': ({ project, id }) => `${project}: nota urgente N${id} salvata. Una run parte appena può, oltre i ritmi e la riserva, e la prende per prima.`,
    'order.echoAnswer': ({ id, text }) => `📋 Dalla dashboard del Director: R${id} risposta: ${text}`,
    'order.echoNote': ({ id, text }) => `📋 Dalla dashboard del Director: nota N${id}: ${text}`,
    'order.echoAction': ({ action, text }) => `📋 Dalla dashboard del Director: ${action}. ${text}`,
    'order.echoPush': ({ text }) => `📋 Dalla dashboard del Director: ${text}`,
    'order.echoLock': ({ text }) => `📋 Dalla dashboard del Director: ${text}`,
    'order.notYou': 'Non sei stato tu? Sul server: jerome director dashboard --new-token',
    'order.wasYou': 'Sei stato tu?',
    'order.me': 'Sì, ero io',
    'order.notMe': 'No, non ero io',
    'push.yes': 'Push',
    'rules.lock': 'Blocca di nuovo',
    'rules.lockOne': ({ group }) => `blocca di nuovo ${group}`,
    'rules.unlocked': 'Sbloccato qui',
    'rules.locked': ({ group }) => `${group} di nuovo bloccato: il lead agent non può più usarlo.`,
    'group.push': 'push (Jérôme ti chiede, poi pusha)',
    'group.gh-merge': 'merge delle pull request',
    'group.gh-release': 'release su GitHub',
    'group.publish': 'pubblicare pacchetti',
    'group.docker-push': 'push di immagini Docker',
    'group.deploy-vercel': 'deploy su Vercel',
    'group.deploy-netlify': 'deploy su Netlify',
    'group.deploy-firebase': 'deploy su Firebase',
    'group.deploy-fly': 'deploy su Fly.io',
    'group.deploy-cloudflare': 'deploy su Cloudflare',
    'group.email': 'invio di email',
    'bot.help': 'Sono il ponte di Jérôme su questo Mac.\n• Rispondi a una domanda, o tocca un\'opzione, per rispondere.\n• Rispondi a un altro messaggio di un progetto, o inizia con #progetto, per lasciargli una nota; la legge il prossimo heartbeat.\n• /status: cosa ti aspetta, in tutti i progetti.\nNon eseguo nient\'altro.',
    'bot.unknown': 'Conosco solo /status e /help.',
    'bot.connected': 'Jérôme è collegato su questo Mac. Qui ti arriva quello che ti aspetta, da tutti i progetti.',
    'bot.test': 'Jérôme: messaggio di prova da questo Mac.',
    'dbot.help': 'Sono Jérôme sul Director, per i progetti di tutti i Mac.\n• Rispondi a una domanda, o tocca un\'opzione, per rispondere.\n• Rispondi a un altro messaggio di un progetto, o inizia con #progetto, per lasciargli una nota; la legge il suo prossimo heartbeat.\n• /status: cosa ti aspetta, in tutti i progetti.\n• /note: le ultime note scritte dalle run, da leggere qui.\nQuello che mandi arriva al suo Mac entro un minuto, e ti riscrivo solo se qualcosa non va. Non eseguo nient\'altro.',
    'dbot.connected': 'Jérôme è collegato sul Director. Qui ti arriva quello che ti aspetta, da tutti i progetti di tutti i Mac.',
    'dbot.test': 'Jérôme: messaggio di prova dal Director.',
    'dbot.sent': ({ project, machine }) => `${project}: mandato a ${machine}, che lo fa entro un minuto.`,
    'dbot.noteUrgent': ({ project }) => `Nota urgente per ${project}: la sua run parte entro un paio di minuti, oltre i ritmi e la riserva, salvo il tetto delle 5 ore.`,
    'dbot.refused': ({ project, error }) => `${project}: ${error}.`,
    'dbot.old': 'Quel messaggio è di prima che Telegram passasse sul Director: /status mostra cosa ti aspetta adesso.',
    'dbot.unknown': ({ name, list }) => `Non c'è un progetto ${name}: ${list}.`,
    'dbot.none': 'Nessun progetto è ancora arrivato al Director.',
    'dbot.notes': 'Le ultime note scritte dalle run: toccane una per leggerla.',
    'dbot.noNotes': 'Ancora nessuna nota: la nota di una run compare qui quando il suo Mac l\'ha mandata, con la riga del quadro che la nomina.',
    'dbot.noteGone': 'Quella nota non è più sul Director: /note elenca quelle che ha.',
    'dbot.noteMore': 'Il resto della nota è nella dashboard.',
    'dbot.lapsed': ({ project }) => `${project}: il suo Mac non l'ha preso entro 10 minuti, quindi non è stato fatto niente. Il Mac è acceso?`,
    'dbot.newToken': ({ address }) => `🔒 La dashboard ha un token nuovo: l'indirizzo usato finora non la apre più, da nessun dispositivo. Quello nuovo:\n${address}\nQuello che è stato fatto però resta: controlla cosa è cambiato in quel progetto.`,
    'dbot.noToken': 'Su questo Director la dashboard non è configurata, quindi non c\'è un token da cambiare.',
    'status.noanswer': 'jerome projects non ha risposto.',
    'status.nothing': ({ n }) => `Niente ti aspetta in ${n} ${n === 1 ? 'progetto' : 'progetti'}: tutto il resto va avanti da solo.`,
    'status.request': ({ id, question }) => `❓ R${id} ${question}`,
    'status.quota': ({ seven, five }) => `Quota: settimana ${seven}%${five !== null ? `, 5 ore ${five}%` : ''}.`,
    'quota.burn': ({ rise, from, to, pace }) => `La quota settimanale sta correndo: +${rise} punti nelle ultime 24 ore (dal ${from}% al ${to}%), contro circa ${pace} al giorno per stare al passo.`,
    'quota.out': ({ day }) => ` A questa velocità finisce ${day}, prima del reset.`,
    'quota.reset': ({ day }) => ` Il reset è ${day}.`,
  },
};

// The text for a key in the user's language.
export function hasText(key) {
  return TEXTS.en[key] !== undefined;
}

export function t(key, values = {}, code = lang()) {
  const text = TEXTS[code]?.[key] ?? TEXTS.en[key];
  if (text === undefined) throw new Error(`no text for ${key}`);
  return typeof text === 'function' ? text(values) : text;
}

// A day as people say it, in the user's language: "on Friday" / "venerdì".
export function dayName(date, code = lang()) {
  const day = date.toLocaleDateString(code === 'it' ? 'it-IT' : 'en-GB', { weekday: 'long' });
  return code === 'it' ? day : `on ${day}`;
}

