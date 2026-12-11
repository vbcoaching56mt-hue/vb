// api/automation/_finParcours.js — 03/12/2026
// Relance « Fin de bilan » (trigger_type = 'fin_parcours'), utilisée par process.js (cron quotidien) et
// trigger-manual.js (bouton « Tester maintenant »). Le nom commence par « _ » : Vercel n'en fait pas une
// fonction appelable depuis Internet, c'est seulement un fichier partagé.
//
// X jours après la DERNIÈRE séance d'un bénéficiaire (delay_days, 1 = le lendemain) :
//   • au bénéficiaire : l'email configuré dans la page Relances (sujet/corps modifiables), avec la liste
//     de ses documents de fin à signer ({{documents_fin}}) et des questionnaires de fin pas encore
//     remplis ({{questionnaires_fin}}, ex. questionnaire de satisfaction) ;
//   • à son formateur : un email « le parcours de X est terminé, documents de fin à signer ».
// Une seule fois par bénéficiaire (automation_logs, reference_type 'fin_parcours' / 'fin_parcours_formateur'),
// sauf si le parcours a été prolongé après l'envoi (séance ajoutée ou décalée) : le mail repart à la nouvelle fin (11/12/2026).
// Même règle de « parcours terminé » que l'application (isModuleCompletedForClient) : toutes les séances
// du module actuel ont une date, et la plus tardive est la date visée.

const echapper = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const lireMeta = (m) => {
  if (m && typeof m === 'object') return m;
  try { const x = JSON.parse(m || '{}'); return (x && typeof x === 'object') ? x : {}; } catch (_) { return {}; }
};
const ajouterJours = (dateStr, n) => {
  const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dateLongue = (dateStr) => {
  try { return new Date(dateStr + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' }); } catch (_) { return dateStr; }
};
const estDuModuleActuel = (s, moduleId) => moduleId == null || moduleId === '' || s.module_id == null || String(s.module_id) === String(moduleId);

// Date de la dernière séance si le parcours est entièrement planifié, sinon null.
function derniereSeance(client, sessions) {
  const lignes = (sessions || []).filter(s => String(s.client_id) === String(client.id) && s.numero_seance != null && estDuModuleActuel(s, client.module_id));
  if (!lignes.length) return null;
  const parSeance = new Map();
  lignes.forEach(s => {
    const k = String(s.numero_seance); const d = s.date ? String(s.date).slice(0, 10) : null;
    const prec = parSeance.has(k) ? parSeance.get(k) : null;
    parSeance.set(k, d && (!prec || d > prec) ? d : prec);
  });
  const dates = Array.from(parSeance.values());
  if (dates.some(d => !d)) return null;
  return dates.sort().pop();
}

const DEFAUT_SUJET = 'Fin de votre bilan : derniers documents à signer';
const DEFAUT_CORPS = "Bonjour {{client_name}},\n\nVotre parcours « {{module_name}} » est maintenant terminé. Merci pour votre confiance !\n\nPour clôturer votre dossier, merci de signer ces derniers documents :\n{{documents_fin}}\n\nMerci aussi de prendre quelques minutes pour répondre au questionnaire de satisfaction :\n{{questionnaires_fin}}\n\nTout se trouve dans votre espace SkorUp, onglet Documents.\n\nBonne continuation !";

function gabaritHtml(nomOrg, corpsHtml, replyTo) {
  const org = echapper(nomOrg || 'SkorUp');
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;">
    <div style="background:#7C3AED;color:white;padding:16px 24px;border-radius:12px 12px 0 0;">
      <strong style="font-size:18px;">${org}</strong>
    </div>
    <div style="background:#f9fafb;padding:24px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;">
      <p style="color:#111827;font-size:14px;line-height:1.6;">${corpsHtml}</p>
      <div style="text-align:center;margin:28px 0 8px;">
        <a href="https://app.skorup.fr" style="display:inline-block;background:#7C3AED;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:13px 30px;border-radius:10px;">Se connecter à SkorUp</a>
      </div>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;">
      <p style="color:#9ca3af;font-size:11px;">Envoyé par ${org} via SkorUp.${replyTo ? ' Vous pouvez répondre directement à cet email.' : ''}</p>
    </div>
  </div>`;
}

const liste = (titres, vide) => (titres.length ? titres.map(t => '• ' + t).join('\n') : vide);

/**
 * @param {object} o
 *   supabase, setting, clients (de l'organisme ou tous), sessions, modulesList, todayStr,
 *   accesDifferes (Set d'id), organisme ({ nom, replyTo }), expediteur (string « from »),
 *   envoyer({ from, to, subject, html, reply_to }) → Promise<{ ok, error }>
 * @returns {Promise<{ envoyes: number, resultats: object[] }>}
 */
async function traiterFinParcours(o) {
  const { supabase, setting, todayStr, organisme, expediteur, envoyer } = o;
  const resultats = [];
  let envoyes = 0;
  const delai = Math.max(0, Number.isFinite(Number(setting.delay_days)) ? Number(setting.delay_days) : 1);
  const dateVisee = ajouterJours(todayStr, -delai);
  const clientsOrg = (o.clients || []).filter(c => String(c.organisation_id || setting.organisation_id) === String(setting.organisation_id));
  const finis = clientsOrg.filter(c => derniereSeance(c, o.sessions) === dateVisee);
  if (!finis.length) return { envoyes, resultats };

  const ids = finis.map(c => c.id);
  const moduleIds = [...new Set(finis.map(c => c.module_id).filter(v => v != null))];
  const formateurIds = [...new Set(finis.map(c => c.formateur_id).filter(v => v != null))];
  const [docsRes, ressRes, repRes, formRes, logsRes] = await Promise.all([
    supabase.from('documents').select('id, nom, user_id, type_document, signe_par_client, signe_par_formateur, assigned_formateur_id, visible_client, metadata').in('user_id', ids),
    moduleIds.length ? supabase.from('module_step_resources').select('id, titre, type, module_id, moment, document_group_id').in('module_id', moduleIds).eq('moment', 'fin') : Promise.resolve({ data: [] }),
    supabase.from('questionnaire_responses').select('client_id, questionnaire_id').in('client_id', ids),
    formateurIds.length ? supabase.from('utilisateurs').select('id, nom, email').in('id', formateurIds) : Promise.resolve({ data: [] }),
    supabase.from('automation_logs').select('client_id, reference_type, sent_at').eq('automation_setting_id', setting.id).in('client_id', ids),
  ]);
  // 11/12/2026 : un mail de fin déjà parti ne bloque que s'il a été envoyé APRÈS la dernière séance actuelle.
  // Si une séance a été ajoutée ou décalée après l'envoi (parcours prolongé), le mail repart à la nouvelle fin.
  const jourParis = (iso) => { try { return new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' }); } catch (_) { return null; } };
  const deja = new Set((logsRes.data || [])
    .filter(l => { const j = l.sent_at ? jourParis(l.sent_at) : null; return !j || j >= dateVisee; })
    .map(l => `${l.client_id}|${l.reference_type}`));
  // 07/12/2026 : formulaires à remplir par le formateur en fin de bilan (metadata.pour_formateur_fin).
  let formulairesFormateur = [], reponsesFormateur = [];
  try {
    const { data: fq } = await supabase.from('module_step_resources').select('id, titre, metadata')
      .eq('type', 'questionnaire').eq('organisation_id', setting.organisation_id).is('module_id', null);
    formulairesFormateur = (fq || []).filter(q => lireMeta(q.metadata).pour_formateur_fin === true);
    if (formulairesFormateur.length) {
      const { data: fr, error: frErr } = await supabase.from('questionnaires_formateur_reponses').select('client_id, questionnaire_id').in('client_id', ids);
      if (!frErr) reponsesFormateur = fr || [];
    }
  } catch (_) { /* rien à rappeler */ }
  const ressources = ressRes.data || [];
  const groupes = ressources.filter(r => r.type === 'document_group' && r.document_group_id).map(r => r.document_group_id);
  let questionnairesGroupes = [];
  if (groupes.length) {
    const { data } = await supabase.from('module_step_resources').select('id, titre, document_group_id').eq('type', 'questionnaire').in('document_group_id', groupes);
    questionnairesGroupes = data || [];
  }

  const journaliser = async (client, email, type, ok) => {
    const { error } = await supabase.from('automation_logs').insert([{
      automation_setting_id: setting.id, client_id: client.id, client_email: email,
      reference_id: String(client.id), reference_type: type,
      sent_at: new Date().toISOString(), status: ok ? 'sent' : 'error', organisation_id: setting.organisation_id,
    }]);
    if (error) console.warn('[fin_parcours] journal non enregistré :', error.message);
  };

  for (const client of finis) {
    const moduleNom = ((o.modulesList || []).find(m => String(m.id) === String(client.module_id)) || {}).nom || client.module_name || 'votre bilan';
    const docsFin = (docsRes.data || []).filter(d => String(d.user_id) === String(client.id) && lireMeta(d.metadata).moment === 'fin');
    const aSignerClient = docsFin.filter(d => !d.signe_par_client && d.type_document === 'À signer').map(d => d.nom);
    const aSignerFormateur = docsFin.filter(d => !d.signe_par_formateur && client.formateur_id != null && String(d.assigned_formateur_id) === String(client.formateur_id)).map(d => d.nom);
    const repondus = new Set((repRes.data || []).filter(r => String(r.client_id) === String(client.id)).map(r => String(r.questionnaire_id)));
    const groupesDuModule = new Set(ressources.filter(r => String(r.module_id) === String(client.module_id) && r.type === 'document_group').map(r => r.document_group_id));
    const questionnaires = [
      ...ressources.filter(r => String(r.module_id) === String(client.module_id) && r.type === 'questionnaire'),
      ...questionnairesGroupes.filter(q => groupesDuModule.has(q.document_group_id)),
    ].filter(q => !repondus.has(String(q.id))).map(q => q.titre);
    const dateFin = dateLongue(dateVisee);

    // 1) Le bénéficiaire.
    if (client.email_contact && !(o.accesDifferes && o.accesDifferes.has(String(client.id))) && !deja.has(`${client.id}|fin_parcours`)) {
      const vars = (str, esc) => {
        const v = (x) => (esc ? echapper(x) : x);
        return String(str || '')
          .replace(/\{\{?client_name\}?\}|\{\{?nom_client\}?\}/g, () => v(client.nom_complet || ''))
          .replace(/\{\{?module_name\}?\}/g, () => v(moduleNom))
          .replace(/\{\{?numero_dossier\}?\}/g, () => v(client.numero_dossier || ''))
          .replace(/\{\{?date_derniere_seance\}?\}/g, () => v(dateFin))
          .replace(/\{\{?documents_fin\}?\}/g, () => v(liste(aSignerClient, '(aucun document en attente de signature)')))
          .replace(/\{\{?questionnaires_fin\}?\}/g, () => v(liste(questionnaires, '(aucun questionnaire en attente)')));
      };
      const sujet = vars(setting.email_subject || DEFAUT_SUJET, false).replace(/[\r\n]+/g, ' ');
      const corps = vars(setting.email_body || DEFAUT_CORPS, true).replace(/\n/g, '<br>');
      const r = await envoyer({ from: expediteur, to: [client.email_contact], subject: sujet, html: gabaritHtml(organisme && organisme.nom, corps, organisme && organisme.replyTo), ...(organisme && organisme.replyTo ? { reply_to: organisme.replyTo } : {}) });
      await journaliser(client, client.email_contact, 'fin_parcours', r.ok);
      if (r.ok) envoyes++;
      resultats.push({ sent: !!r.ok, trigger: 'fin_parcours', destinataire: 'beneficiaire' });
    }

    // 2) Son formateur.
    const formateur = (formRes.data || []).find(f => String(f.id) === String(client.formateur_id));
    const formulairesARemplir = formulairesFormateur
      .filter(q => { const l = lireMeta(q.metadata).pour_formateur_modules; return !Array.isArray(l) || l.length === 0 || l.map(String).includes(String(client.module_id)); })
      .filter(q => !reponsesFormateur.some(r => String(r.client_id) === String(client.id) && String(r.questionnaire_id) === String(q.id)))
      .map(q => q.titre);
    if (formateur && formateur.email && !deja.has(`${client.id}|fin_parcours_formateur`)) {
      const nom = echapper(client.nom_complet || 'votre bénéficiaire');
      const corps = [
        `Bonjour ${echapper(formateur.nom || '')},`, '',
        `Le parcours de ${nom} (${echapper(moduleNom)}) s'est terminé le ${echapper(dateFin)}.`, '',
        aSignerFormateur.length ? 'Documents de fin à signer de votre côté :' : "Vous n'avez aucun document de fin à signer pour ce parcours.",
        ...(aSignerFormateur.length ? [echapper(liste(aSignerFormateur, ''))] : []), '',
        aSignerFormateur.length ? 'Ils sont dans votre espace SkorUp, onglet « Docs Administratifs ».' : '',
        ...(formulairesARemplir.length ? ['', 'Merci aussi de remplir pour ce bénéficiaire :', echapper(liste(formulairesARemplir, '')),
          'Vous le trouvez sur votre accueil SkorUp, ou dans sa fiche, onglet « Questionnaires ».'] : []),
      ].join('\n').replace(/\n/g, '<br>');
      const sujet = `Fin de parcours de ${String(client.nom_complet || 'votre bénéficiaire').replace(/[\r\n]+/g, ' ')} : documents à signer`;
      const r = await envoyer({ from: expediteur, to: [formateur.email], subject: sujet, html: gabaritHtml(organisme && organisme.nom, corps, organisme && organisme.replyTo), ...(organisme && organisme.replyTo ? { reply_to: organisme.replyTo } : {}) });
      await journaliser(client, formateur.email, 'fin_parcours_formateur', r.ok);
      if (r.ok) envoyes++;
      resultats.push({ sent: !!r.ok, trigger: 'fin_parcours', destinataire: 'formateur' });
    }
  }
  return { envoyes, resultats };
}

module.exports = { traiterFinParcours, derniereSeance, DEFAUT_SUJET, DEFAUT_CORPS };
