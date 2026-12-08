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

const SKULL_BASE = `pterional, orbitozygomatic, retrosigmoid, translabyrinthine, far lateral,
transsphenoidal, endoscopic endonasal approach, supraorbital keyhole, interhemispheric,
transcallosal, supracerebellar infratentorial, anterior petrosectomy, Kawase approach,
cavernous sinus, Meckel's cave, cerebellopontine angle, CPA, foramen magnum, clivus,
tentorium, sylvian fissure, anterior clinoidectomy, optic canal, nasoseptal flap, CSF leak,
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

export const DEFAULT_TERMS: string[] = [
  ...split(VASCULAR),
  ...split(TUMOR),
  ...split(SKULL_BASE),
  ...split(FUNCTIONAL),
  ...split(SPINE),
  ...split(TRAUMA_CSF),
  ...split(TRIALS),
];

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
