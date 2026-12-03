// api/automation/trigger-manual.js
//
// Remplace l'ancienne logique 100% côté navigateur de "Tester maintenant" (bouton dans
// AutomationSettingsView / triggerManual côté client) qui présentait deux failles critiques :
//   1. Les requêtes automation_settings/clients/sessions n'étaient filtrées par AUCUN organisation_id
//      → un admin d'un organisme pouvait déclencher l'envoi d'emails à des clients d'un AUTRE organisme.
//   2. La clé API Resend était lue depuis une variable REACT_APP_RESEND_API_KEY, donc compilée en clair
//      dans le bundle JS envoyé à chaque navigateur → n'importe quel utilisateur pouvait la récupérer.
//
// Cette fonction serverless s'exécute côté serveur (jamais exposée au navigateur), vérifie que
// l'appelant est bien authentifié ET admin d'un organisme (via son token Supabase), puis ne traite
// QUE les relances/clients/séances de CET organisme — jamais ceux d'un autre.
//
// Reprend la structure et les variables d'environnement déjà utilisées par api/automation/process.js
// (le cron quotidien existant) : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, FROM_EMAIL.
// Si ce cron fonctionne déjà en production, ces variables sont déjà configurées sur Vercel.
//
// CORRECTIF (2026-07-28) :
//   - Le contrôle admin comparait utilisateurs.id (clé interne) à l'UID Supabase Auth au lieu de
//     utilisateurs.auth_uid → rejetait à tort de vrais administrateurs ("Réservé aux administrateurs
//     d'un organisme"). Corrigé pour comparer sur auth_uid, avec repli par email comme app_current_role().
//   - L'envoi passait par le SDK npm "resend", absent de package.json → risque de crash au déploiement
//     ("Cannot find module 'resend'"). Remplacé par un appel fetch direct à l'API Resend, comme process.js.
//   - Le calcul de date ("aujourd'hui" / "demain") utilisait new Date() en UTC (heure du serveur Vercel),
//     pas l'heure française des dates de séances saisies → aucune séance ne correspondait, selon l'heure
//     du test. Corrigé pour calculer la date du jour dans le fuseau Europe/Paris (même correctif que
//     process.js).

const { createClient } = require('@supabase/supabase-js');
const { traiterFinParcours } = require('./_finParcours'); // 03/12/2026 : relance « Fin de bilan »

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const resendApiKey = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.FROM_EMAIL || 'SkorUp <noreply@skorup.fr>';
const FROM_EMAIL_ORG = FROM_EMAIL;

// UX (2026-10-12) : emails envoyés au nom de l'organisme de formation (« VB Coaching via SkorUp »),
// avec réponse possible vers l'administrateur de l'organisme (plus rassurant pour le client, et
// meilleure délivrabilité qu'un message anonyme « SkorUp »).
const ADRESSE_EXPEDITEUR = ((FROM_EMAIL_ORG.match(/<([^>]+)>/) || [])[1] || FROM_EMAIL_ORG).trim();
function expediteurPour(nomOrganisme) {
  const nom = String(nomOrganisme || '').replace(/[\r\n"<>\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return nom ? `"${nom} via SkorUp" <${ADRESSE_EXPEDITEUR}>` : FROM_EMAIL_ORG;
}
async function infosOrganisme(supabase, organisationId) {
  if (!organisationId) return { nom: '', replyTo: null };
  const [orgRes, adminRes] = await Promise.all([
    supabase.from('organisations').select('nom, subscription_status, subscribed_plan').eq('id', organisationId).maybeSingle(),
    supabase.from('utilisateurs').select('email').eq('organisation_id', organisationId).eq('role', 'admin').order('id', { ascending: true }).limit(1),
  ]);
  const email = adminRes && adminRes.data && adminRes.data[0] && adminRes.data[0].email;
  // Emails au nom de l'organisme = personnalisation de marque, réservée aux offres Pro et Illimité
  // (même règle que l'application : pendant l'essai gratuit, règles de l'offre Essentiel). Pour les
  // autres offres, l'email reste signé « SkorUp » ; seule la réponse vers l'organisme est conservée.
  const org = (orgRes && orgRes.data) || {};
  const offre = String(org.subscribed_plan || '').split('_')[0];
  const estPro = org.subscription_status !== 'trialing' && (offre === 'pro' || offre === 'illimite');
  return {
    nom: estPro ? (org.nom || '') : '',
    replyTo: email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim()) ? String(email).trim() : null,
  };
}
function htmlEchappe(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── Utilitaires de dates fuseau France (identiques à api/automation/process.js) ────────────
function todayInParisStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
}
function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().split('T')[0];
}

function escapeHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// SÉCURITÉ (2026-10-12) : esc = true pour le corps HTML de l'email — les valeurs (nom du client,
// titre de séance…) y sont neutralisées. L'objet de l'email (texte simple) n'en a pas besoin.
function interpolate(str, vars, esc = false) {
  const v = (x) => (esc ? escapeHtml(x || '') : (x || ''));
  return (str || '')
    .replace(/\{nom_client\}|\{client_name\}|\{\{nom_client\}\}|\{\{client_name\}\}/g, () => v(vars.clientName))
    .replace(/\{date_seance\}|\{session_date\}|\{\{date_seance\}\}|\{\{session_date\}\}/g, () => v(vars.sessionDate))
    .replace(/\{titre_seance\}|\{session_title\}|\{\{titre_seance\}\}|\{\{session_title\}\}/g, () => v(vars.sessionTitle))
    .replace(/\{heure_seance\}|\{session_time\}|\{\{heure_seance\}\}|\{\{session_time\}\}/g, () => v(vars.sessionTime))
    .replace(/\{numero_seance\}|\{session_number\}|\{\{numero_seance\}\}|\{\{session_number\}\}/g, () => v(vars.sessionNumber))
    .replace(/\{numero_dossier\}|\{\{numero_dossier\}\}/g, () => v(vars.numeroDossier))
    .replace(/\{module_name\}|\{\{module_name\}\}/g, () => v(vars.moduleName));
}

// ── Audit 04/11/2026 : quota commun d'e-mails ─────────────────────────────────────────────────
// L'offre gratuite de Resend permet 100 e-mails par jour pour TOUTE la plateforme. Chaque envoi réserve
// d'abord une place (fonction SQL skorup_reserver_email, SQL « lot2_quotas ») : les envois courants
// s'arrêtent à 75 par jour, pour garder une réserve aux codes de signature et aux liens d'accès (95).
// Si le SQL n'est pas lancé ou si la base ne répond pas, l'envoi n'est jamais bloqué par le compteur.
// options.quota = { prioritaire, cle, limite } (cle/limite : plafond par jour propre à un usage).
const MESSAGE_QUOTA_EMAIL = 'Limite quotidienne d\'e-mails atteinte pour la plateforme : envoi reporté, réessayez demain.';
let _clientQuotaEmail = null;
async function fetchResend(url, options = {}) {
  const { quota = {}, ...opts } = options;
  try {
    if (!_clientQuotaEmail) _clientQuotaEmail = supabaseAdmin;
    const { data, error } = await _clientQuotaEmail.rpc('skorup_reserver_email', {
      p_prioritaire: !!quota.prioritaire, p_cle: quota.cle || null, p_limite: quota.limite || null,
    });
    if (!error && data === false) {
      console.warn('[quota e-mails] envoi refusé :', quota.cle || (quota.prioritaire ? 'prioritaire' : 'courant'));
      return { ok: false, status: 429, quota: true, json: async () => ({ message: MESSAGE_QUOTA_EMAIL }), text: async () => MESSAGE_QUOTA_EMAIL };
    }
  } catch (_) { /* compteur indisponible : on envoie quand même */ }
  return fetch(url, opts);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    // ── 1. Authentifier l'appelant via son token Supabase (jamais faire confiance à un id envoyé par le client) ──
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Authentification requise.' });

    const { data: authData, error: authErr } = await supabaseAdmin.auth.getUser(token);
    if (authErr || !authData?.user) return res.status(401).json({ error: 'Session invalide ou expirée.' });

    // ── 2. Vérifier que l'appelant est bien admin d'un organisme — organisation_id vient de SA ligne
    //         utilisateurs, jamais d'un paramètre envoyé par le navigateur ──
    // IMPORTANT : utilisateurs.id est la clé interne de l'application, PAS l'UID Supabase Auth.
    // authData.user.id est l'UID Auth, qui doit être comparé à utilisateurs.auth_uid (jamais à
    // utilisateurs.id — c'est cette comparaison erronée qui faisait échouer ce contrôle pour de
    // vrais administrateurs). On reprend le même repli par email que app_current_role() /
    // app_current_org_id() (voir hotfix_backfill_auth_uid.sql / hotfix2_email_fallback_functions.sql)
    // pour les comptes plus anciens dont auth_uid ne serait pas encore renseigné.
    let { data: callerRow, error: callerErr } = await supabaseAdmin
      .from('utilisateurs')
      .select('role, organisation_id')
      .eq('auth_uid', authData.user.id)
      .maybeSingle();

    if (!callerErr && !callerRow && authData.user.email) {
      const fallback = await supabaseAdmin
        .from('utilisateurs')
        .select('role, organisation_id')
        .is('auth_uid', null)
        .eq('email', authData.user.email)
        .maybeSingle();
      callerRow = fallback.data;
      callerErr = fallback.error;
    }

    if (callerErr || !callerRow || callerRow.role !== 'admin' || !callerRow.organisation_id) {
      // SÉCURITÉ (2026-10-12) : plus aucun détail technique renvoyé au navigateur.
      return res.status(403).json({ error: 'Réservé aux administrateurs d\'un organisme.' });
    }
    const organisationId = callerRow.organisation_id;

    // ── 3. Lire les relances actives DE CET ORGANISME UNIQUEMENT ──
    const { data: activeSettings, error: settErr } = await supabaseAdmin
      .from('automation_settings')
      .select('*')
      .eq('is_active', true)
      .eq('organisation_id', organisationId);
    if (settErr) throw settErr;
    if (!activeSettings?.length) {
      return res.status(200).json({ sent: 0, simulated: 0, message: 'Aucune relance active configurée.' });
    }

    // ── 4. Lire clients + séances + modules, SCOPÉS au même organisme ──
    // NB (2026-07-29) : clients.module_name est une colonne texte legacy, jamais renseignée nulle
    // part dans l'app (ni à la création du client, ni à l'assignation d'un module) — elle contient
    // une valeur figée/obsolète pour certains clients plutôt que le vrai nom du module actuellement
    // assigné. Le vrai nom vient de la table modules (modules.nom), retrouvé via clients.module_id.
    const [{ data: clients }, { data: sessions }, { data: modulesList }] = await Promise.all([
      supabaseAdmin.from('clients').select('id, nom_complet, email_contact, formateur_id, numero_dossier, module_name, module_id').eq('organisation_id', organisationId),
      supabaseAdmin.from('sessions').select('id, date, client_id, nom, type_activite, statut_client, numero_seance, heure_debut, module_id').eq('organisation_id', organisationId),
      supabaseAdmin.from('modules').select('id, nom').eq('organisation_id', organisationId),
    ]);

    // 2026-10-21 : dossiers créés « sans envoyer d'email » (clients.acces_differe) → aucun email
    // automatique tant que l'accès n'a pas été envoyé. Si la colonne n'existe pas : liste vide.
    const { data: _differes, error: _differesErr } = await supabaseAdmin.from('clients').select('id').eq('acces_differe', true).eq('organisation_id', organisationId);
    const accesDifferes = new Set(_differesErr ? [] : (_differes || []).map(r => String(r.id)));

    const todayStr = todayInParisStr();

    // ── 5. Construire la liste des emails à envoyer (même logique que l'ancien code client) ──
    const emailQueue = [];
    const dejaEnFile = new Set(); // audit 04/11/2026 : un seul e-mail par relance et par client pour ce clic
    const debugSettingsInfo = []; // MARQUEUR DE DEBUG TEMPORAIRE (2026-07-28) — à retirer ensuite.
    const debugSessionInfo = []; // MARQUEUR DE DEBUG TEMPORAIRE (2026-07-29) — à retirer ensuite.
    const reglagesFinParcours = []; // 03/12/2026 : traités à part (voir _finParcours.js)
    for (const setting of activeSettings) {
      let targetSessions = [];
      if (setting.trigger_type === 'fin_parcours') { reglagesFinParcours.push(setting); continue; }
      let debugDs = null;

      if (setting.trigger_type === 'reminder_before_session') {
        const offset = Math.abs(setting.delay_days ?? 1);
        const ds = addDaysToDateStr(todayStr, offset);
        debugDs = ds;
        targetSessions = (sessions || []).filter(s => s.date === ds);
      } else if (setting.trigger_type === 'no_signature') {
        const offset = Math.abs(setting.delay_days ?? 2);
        const ds = addDaysToDateStr(todayStr, -offset);
        debugDs = ds;
        targetSessions = (sessions || []).filter(s =>
          s.date === ds && s.statut_client !== 'Signé' && s.statut_client !== 'signé'
        );
      } else if (setting.timing_direction) {
        // Type personnalisé (ajouté 2026-07-29) : module ciblé (ou tous), séance ciblée (ou toutes),
        // avant/après, et condition optionnelle "seulement si non signée". Les sessions sont déjà
        // scopées à cet organisme par la requête plus haut, donc pas besoin de re-filtrer organisation_id ici.
        const offset = Math.abs(setting.delay_days ?? 1);
        const ds = setting.timing_direction === 'after'
          ? addDaysToDateStr(todayStr, -offset)
          : addDaysToDateStr(todayStr, offset);
        debugDs = ds;
        targetSessions = (sessions || [])
          .filter(s => s.date === ds)
          .filter(s => !setting.target_module_id || String(s.module_id) === String(setting.target_module_id))
          .filter(s => setting.target_numero_seance == null || String(s.numero_seance) === String(setting.target_numero_seance))
          .filter(s => !setting.require_unsigned || (s.statut_client !== 'Signé' && s.statut_client !== 'signé'));
      }

      debugSettingsInfo.push({
        settingId: setting.id,
        triggerType: setting.trigger_type,
        delayDays: setting.delay_days,
        computedTargetDate: debugDs,
        matchedSessionsCount: targetSessions.length,
      });

      for (const session of targetSessions) {
        const client = (clients || []).find(c => String(c.id) === String(session.client_id));

        if (client && accesDifferes.has(String(client.id))) {
          debugSessionInfo.push({ sessionId: session.id, settingId: setting.id, clientId: session.client_id, clientFound: true, skippedReason: 'acces_non_envoye' });
          continue;
        }
        if (!client?.email_contact) {
          debugSessionInfo.push({
            sessionId: session.id, settingId: setting.id, clientId: session.client_id,
            clientFound: !!client, clientEmail: client ? (client.email_contact || null) : null,
            skippedReason: !client ? 'client_introuvable' : 'client_sans_email_contact',
          });
          continue;
        }

        const { data: existing, error: existingErr } = await supabaseAdmin.from('automation_logs')
          .select('id').eq('automation_setting_id', setting.id).eq('client_id', client.id)
          .gte('sent_at', todayStr + 'T00:00:00Z').limit(1);
        // Audit 04/11/2026 : déjà envoyé aujourd'hui, ou déjà dans la liste de ce clic (2 séances le même jour).
        const cleEnvoi = `${setting.id}|${client.id}`;
        const existingRow = (existing && existing[0]) || (dejaEnFile.has(cleEnvoi) ? { id: 'en_file' } : null);
        dejaEnFile.add(cleEnvoi);

        if (existingRow) {
          debugSessionInfo.push({
            sessionId: session.id, settingId: setting.id, clientId: session.client_id,
            clientFound: true, clientEmail: client.email_contact,
            skippedReason: 'deja_envoye_aujourdhui', existingLogId: existingRow.id,
          });
          continue;
        }

        debugSessionInfo.push({
          sessionId: session.id, settingId: setting.id, clientId: session.client_id,
          clientFound: true, clientEmail: client.email_contact,
          existingLogCheckError: existingErr ? existingErr.message : null,
          skippedReason: null, willBeQueued: true,
        });

        const clientName = client.nom_complet || '';
        const sessionDate = session.date
          ? new Date(session.date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
          : '';
        // session.nom est le vrai titre lisible de la séance (ex : "Séance 2 - Émargement de
        // présence") — session.type_activite est une catégorie technique (ex : "signature"),
        // pas un titre, donc on ne l'utilise qu'en dernier repli. Vérifié en base le 2026-07-29.
        const sessionTitle = session.nom || session.type_activite || `Séance n°${session.numero_seance ?? ''}`;
        const sessionTime = session.heure_debut || '';
        const sessionNumber = session.numero_seance != null ? String(session.numero_seance) : '';
        const numeroDossier = client.numero_dossier || '';
        // Priorité au vrai nom du module (table modules, via client.module_id) — client.module_name
        // n'est utilisé qu'en dernier repli pour d'anciens clients sans module_id renseigné.
        const moduleName = (modulesList || []).find(m => String(m.id) === String(client.module_id))?.nom
          || client.module_name || '';
        const vars = { clientName, sessionDate, sessionTitle, sessionTime, sessionNumber, numeroDossier, moduleName };

        emailQueue.push({
          setting, client, clientName, session,
          subject: interpolate(setting.email_subject, vars),
          body: interpolate(setting.email_body, vars, true),
        });
      }
    }

    // 03/12/2026 : relance « Fin de bilan » (bénéficiaires dont la dernière séance date de X jours).
    let sentFin = 0, simulatedFin = 0;
    for (const setting of reglagesFinParcours) {
      try {
        const orgFin = await infosOrganisme(supabaseAdmin, organisationId);
        const envoyer = async (message) => {
          if (!resendApiKey) { simulatedFin++; return { ok: true }; }
          try {
            const r = await fetchResend('https://api.resend.com/emails', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(message),
            });
            if (r.ok) { sentFin++; return { ok: true }; }
            const e = await r.json().catch(() => ({}));
            return { ok: false, error: e.message || `HTTP ${r.status}` };
          } catch (e) { return { ok: false, error: e.message }; }
        };
        await traiterFinParcours({
          supabase: supabaseAdmin, setting: { ...setting, organisation_id: organisationId },
          clients: (clients || []).map(c => ({ ...c, organisation_id: organisationId })), sessions, modulesList,
          todayStr, accesDifferes, organisme: orgFin, expediteur: expediteurPour(orgFin.nom), envoyer,
        });
      } catch (e) {
        console.warn('[automation/trigger-manual] fin de bilan :', e.message);
      }
    }

    if (emailQueue.length === 0) {
      return res.status(200).json({
        sent: sentFin, simulated: simulatedFin,
        ...(sentFin + simulatedFin === 0 ? { message: "Aucun email à envoyer aujourd'hui (aucune séance correspondante)." } : {}),
      });
    }

    // ── 6. Envoyer via Resend (clé jamais exposée au navigateur) — appel fetch direct, sans
    //         dépendre du SDK npm "resend" (absent de package.json) ──
    const resendConfigured = !!resendApiKey;
    const organisme = await infosOrganisme(supabaseAdmin, organisationId);
    const nomOrg = htmlEchappe(organisme.nom || 'SkorUp');
    let sent = 0, simulated = 0;
    const debugSendResults = []; // MARQUEUR DE DEBUG TEMPORAIRE (2026-07-29) — à retirer ensuite.

    for (const item of emailQueue) {
      let ok = false;
      let errMsg = null;

      if (resendConfigured) {
        try {
          const resendResp = await fetchResend('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendApiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: expediteurPour(organisme.nom),
              to: [item.client.email_contact],
              subject: item.subject,
              ...(organisme.replyTo ? { reply_to: organisme.replyTo } : {}),
              html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
                <div style="background:#7C3AED;color:white;padding:16px 24px;border-radius:12px 12px 0 0;font-size:18px;font-weight:bold;">${nomOrg}</div>
                <div style="background:#f9fafb;padding:24px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;">
                  <p style="color:#111827;font-size:14px;line-height:1.7;">${(item.body || '').replace(/\n/g, '<br>')}</p>
                  <div style="text-align:center;margin:28px 0 8px;">
                    <a href="https://app.skorup.fr" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:13px 30px;border-radius:10px;">Se connecter à SkorUp</a>
                  </div>
                  <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;">
                  <p style="color:#9ca3af;font-size:11px;">Envoyé par ${nomOrg} via SkorUp.${organisme.replyTo ? ' Vous pouvez répondre directement à cet email.' : ''}</p>
                </div>
              </div>`,
            }),
          });

          if (resendResp.ok) {
            ok = true;
          } else {
            const errBody = await resendResp.json().catch(() => ({}));
            errMsg = errBody.message || `Resend erreur HTTP ${resendResp.status}`;
          }
        } catch (e) {
          errMsg = 'Erreur réseau Resend : ' + e.message;
        }
        if (ok) sent++;
      } else {
        ok = true;
        simulated++;
        errMsg = 'Simulation — RESEND_API_KEY non configurée côté serveur (Vercel).';
      }

      debugSendResults.push({
        clientEmail: item.client.email_contact,
        ok, errMsg, resendConfigured, fromEmail: FROM_EMAIL,
      });

      // NB : la table automation_logs n'a pas de colonnes email_subject/email_to/trigger_type/
      // error_message (vérifié 2026-07-29) — elle utilise client_email/reference_id/reference_type.
      const { error: logInsertErr } = await supabaseAdmin.from('automation_logs').insert([{
        automation_setting_id: item.setting.id,
        client_id: item.client.id,
        client_email: item.client.email_contact,
        reference_id: String(item.session.id),
        reference_type: 'session',
        sent_at: new Date().toISOString(),
        status: ok ? (resendConfigured ? 'sent' : 'simulated') : 'error',
        organisation_id: organisationId,
      }]);
      if (logInsertErr) debugSendResults[debugSendResults.length - 1].logInsertError = logInsertErr.message;
    }

    const failed = debugSendResults.filter(r => !r.ok).length;
    if (failed) console.warn('[automation/trigger-manual] envois échoués :', debugSendResults.filter(r => !r.ok));
    return res.status(200).json({ sent: sent + sentFin, simulated: simulated + simulatedFin, failed });
  } catch (err) {
    console.error('[automation/trigger-manual]', err);
    return res.status(500).json({ error: 'Erreur interne lors de l\'envoi des relances.' });
  }
};
