// Default vocabulary sent to the speech recognizer as context, so that
// neurosurgical terms are recognized instead of being replaced by
// similar-sounding everyday words. Users add talk-specific terms in settings.

const VASCULAR = `aneurysm, subarachnoid hemorrhage, SAH, arteriovenous malformation, AVM,
dural arteriovenous fistula, dAVF, cavernoma, cavernous malformation, moyamoya,
STA-MCA bypass, EC-IC bypass, clipping, coiling, flow diverter, Pipeline, WEB device,
stent-assisted coiling, mechanical thrombectomy, vasospasm, delayed cerebral ischemia,
Hunt-Hess, WFNS, modified Fisher, Spetzler-Martin, Borden, Cognard, modified Rankin Scale, mRS,
MMA embolization, middle meningeal artery, chronic subdural hematoma, carotid endarterectomy,
ICA, MCA, ACA, PCA, PICA, AICA, SCA, AComm, PComm, basilar apex, vertebral artery,
DSA, CTA, ICG videoangiography, indocyanine green, Onyx, nimodipine`;

const TUMOR = `glioblastoma, GBM, IDH-mutant, IDH wild-type, MGMT methylation, 1p/19q codeletion,
astrocytoma, oligodendroglioma, meningioma, Simpson grade, vestibular schwannoma, Koos grade,
House-Brackmann, pituitary adenoma, PitNET, Knosp grade, craniopharyngioma, ependymoma,
medulloblastoma, hemangioblastoma, chordoma, chondrosarcoma, brain metastasis, 5-ALA,
fluorescence-guided surgery, awake craniotomy, extent of resection, gross total resection, GTR,
subtotal resection, supramaximal resection, temozolomide, Stupp protocol, bevacizumab,
vorasidenib, tumor treating fields, TTFields, stereotactic radiosurgery, SRS, Gamma Knife,
CyberKnife, laser interstitial thermal therapy, LITT, RANO criteria, Karnofsky, KPS,
direct cortical stimulation, subcortical mapping, tractography, DTI, corticospinal tract,
arcuate fasciculus, supplementary motor area, SMA syndrome`;

const SKULL_BASE = `pterional, orbitozygomatic, frontotemporal orbitozygomatic, FTOZ, subfrontal,
bifrontal transbasal, supraorbital keyhole, lateral supraorbital, interhemispheric, transcallosal,
subtemporal, middle fossa approach, extended middle fossa approach, anterior petrosectomy,
Kawase approach, Kawase triangle, posterior petrosectomy, presigmoid, retrolabyrinthine,
translabyrinthine, transcochlear, combined petrosal approach, retrosigmoid,
retrosigmoid suprameatal, far lateral, transcondylar, extreme lateral,
supracerebellar infratentorial, telovelar, transsphenoidal, endoscopic endonasal approach, EEA,
transplanum, transtuberculum, transclival, transpterygoid, infratemporal fossa approach,
Fisch type A, Dolenc approach, extradural anterior clinoidectomy, anterior clinoidectomy,
pretemporal transcavernous, transcavernous, interdural dissection, middle fossa peeling,
dura propria, periosteal dura, meningo-orbital band, MOB,
cavernous sinus, lateral wall of the cavernous sinus, Meckel's cave, Parkinson's triangle,
Glasscock's triangle, anteromedial triangle, anterolateral triangle, Mullan's triangle,
Trautmann's triangle, Dorello's canal, petrous apex, petrous ridge, petroclival, sphenopetroclival,
clivus, tuberculum sellae, planum sphenoidale, anterior clinoid process, posterior clinoid process,
optic strut, optic canal, falciform ligament, distal dural ring, proximal dural ring, carotid cave,
superior orbital fissure, SOF, foramen rotundum, foramen ovale, foramen spinosum, foramen lacerum,
V1, V2, V3, gasserian ganglion, trigeminal impression, porus trigeminus,
GSPN, greater superficial petrosal nerve, lesser petrosal nerve, geniculate ganglion, facial hiatus,
arcuate eminence, superior semicircular canal, cochlea, internal acoustic canal, IAC,
porus acusticus, fundus of the IAC, Bill's bar, transverse crest, tegmen tympani, eustachian tube,
tensor tympani, petrous ICA, horizontal petrous carotid, paraclival carotid, petrolingual ligament,
superior petrosal sinus, SPS, inferior petrosal sinus, sphenoparietal sinus, sigmoid sinus,
transverse sinus, jugular bulb, jugular foramen, jugular tubercle, hypoglossal canal,
occipital condyle, vein of Labbe, superior petrosal vein, Dandy's vein, tentorial incisura,
tentorium, Liliequist membrane, oculomotor triangle, oculomotor nerve, trochlear nerve,
abducens nerve, facial nerve, cochlear nerve, lower cranial nerves, vidian nerve, vidian canal,
pterygopalatine fossa, infratemporal fossa, sphenoid sinus, sella, diaphragma sellae,
pituitary stalk, cerebellopontine angle, CPA, foramen magnum, sylvian fissure,
endolymphatic sac, mastoidectomy, sinodural angle, labyrinthectomy, digastric groove,
sphenoid wing meningioma, clinoidal meningioma, tuberculum sellae meningioma,
olfactory groove meningioma, petroclival meningioma, trigeminal schwannoma,
jugular foramen schwannoma, glomus jugulare, paraganglioma, epidermoid cyst,
esthesioneuroblastoma, nasoseptal flap, pericranial flap, fascia lata, fat graft,
multilayer reconstruction, lumbar drain, CSF leak, facial nerve monitoring, ABR,
hearing preservation, diamond burr, eggshell drilling, skeletonize, blue line,
ultrasonic aspirator, CUSA, internal debulking, arachnoid plane, devascularization,
exoscope, neuronavigation, intraoperative MRI`;

const FUNCTIONAL = `deep brain stimulation, DBS, subthalamic nucleus, STN, GPi, VIM,
focused ultrasound, MRgFUS, thalamotomy, pallidotomy, stereo-EEG, SEEG,
responsive neurostimulation, RNS, vagus nerve stimulation, VNS, hemispherotomy,
corpus callosotomy, anterior temporal lobectomy, amygdalohippocampectomy,
mesial temporal sclerosis, microvascular decompression, MVD, trigeminal neuralgia,
hemifacial spasm, spinal cord stimulation, SCS, intrathecal baclofen, DREZ lesioning,
brain-computer interface, Engel class`;

const SPINE = `ACDF, anterior cervical discectomy and fusion, laminoplasty, laminectomy,
TLIF, PLIF, OLIF, XLIF, ALIF, LLIF, pedicle screw, lateral mass screw, cortical bone trajectory,
cervical disc arthroplasty, OPLL, degenerative cervical myelopathy, spondylolisthesis,
pedicle subtraction osteotomy, PSO, sagittal vertical axis, SVA, pelvic incidence,
lumbar lordosis, PI-LL mismatch, proximal junctional kyphosis, PJK, kyphoplasty, vertebroplasty,
endoscopic spine surgery, unilateral biportal endoscopy, UBE, mJOA, ASIA impairment scale,
Chiari malformation, syringomyelia, tethered cord, intramedullary tumor, odontoid fracture,
atlantoaxial instability, C1-C2 fusion, Harms technique, pseudarthrosis, cage subsidence`;

const TRAUMA_CSF = `decompressive craniectomy, epidural hematoma, acute subdural hematoma,
diffuse axonal injury, Glasgow Coma Scale, GCS, intracranial pressure, ICP,
cerebral perfusion pressure, CPP, external ventricular drain, EVD, ventriculoperitoneal shunt,
VP shunt, programmable valve, endoscopic third ventriculostomy, ETV,
normal pressure hydrocephalus, NPH, cranioplasty, hyperosmolar therapy, mannitol,
hypertonic saline, brain tissue oxygen, PbtO2, intraoperative neuromonitoring, IONM,
MEP, SSEP, D-wave, burst suppression`;

const TRIALS = `ISAT, ISUIA, BRAT, ARUBA, DECRA, RESCUEicp, CRASH-3, STICH, MISTIE III,
CLEAR III, EMBOLISE, STEM, MAGIC-MT, ENRICH, SWITCH, EORTC, RTOG, INDIGO, EARLYSTIM`;

function split(block: string): string[] {
  return block.split(',').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function unique(terms: string[]): string[] {
  const seen = new Set<string>();
  return terms.filter((t) => {
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Skull base first: where the recognizer's context has to be trimmed to fit,
// the end of the list is what goes.
export const DEFAULT_TERMS: string[] = unique([
  ...split(SKULL_BASE),
  ...split(TUMOR),
  ...split(VASCULAR),
  ...split(FUNCTIONAL),
  ...split(SPINE),
  ...split(TRAUMA_CSF),
  ...split(TRIALS),
]);

/** One term per line or comma-separated; blank lines and duplicates dropped. */
export function parseTerms(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\n,，、]/)) {
    const t = raw.trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}
