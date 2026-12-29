const express = require("express");
const vacancyRouter  = express.Router();

const { Vacancy, IT_SKILLS } = require("../models/vacancyModel");
const enterpriseMiddleware  = require("../middleware/enterpriseMiddleware");
// Pestañas que habilita el dueño a cada empleado (el dueño pasa siempre)
const { requireSection }    = enterpriseMiddleware;
const certifiedMiddleware   = require("../middleware/certificatedMiddleware");
const authMiddleware        = require("../middleware/authMiddleware");
const adminMiddleware       = require("../middleware/adminMiddleware");
const { notifyNewApplicant } = require("../sseManager/sseApplicants");
const { notifyUser, userSseHandler } = require("../sseManager/sseUserNotifications");
const { CV }                         = require("../models/cvModel");
// Firebase arriba con el resto de imports — no dentro de las rutas
const auth = require("../config/firebase");

const esProduccion = process.env.NODE_ENV === "production";

const VALID_EXPERIENCE = ["Junior", "Semi-Senior", "Senior", "Lead", "Manager"];
const VALID_MODALITY   = ["Remoto", "Presencial", "Híbrido"];
const VALID_CONTRACT   = ["Full-time", "Part-time", "Freelance", "Pasantía"];
const VALID_STATUS     = ["active", "paused", "closed"];
const VALID_CURRENCIES = ["USD", "ARS", "EUR", "BRL"];
const SKILL_BRANCHES   = ["roles", "habilidades", "herramientas"];

// ─── Helper: filtro Mongo para buscar una skill en cualquiera de las 3 ramas ──
function buildSkillFilter(skill) {
  const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex   = new RegExp(`^${escaped}$`, "i");
  return {
    $or: [
      { "skills.roles":        { $elemMatch: { $regex: regex } } },
      { "skills.habilidades":  { $elemMatch: { $regex: regex } } },
      { "skills.herramientas": { $elemMatch: { $regex: regex } } },
    ],
  };
}

function validateVacancyBody(body, partial = false) {
  const errors = [];
  const has = (key) => body[key] !== undefined && body[key] !== null;

  if (!partial || has("title")) {
    if (!has("title") || typeof body.title !== "string" || !body.title.trim()) {
      errors.push("title: requerido y debe ser un string no vacío");
    } else if (body.title.trim().length > 120) {
      errors.push("title: máximo 120 caracteres");
    }
  }

  if (!partial || has("description")) {
    if (!has("description") || typeof body.description !== "string" || !body.description.trim()) {
      errors.push("description: requerido y debe ser un string no vacío");
    }
  }

  if (!partial || has("requirements")) {
    if (!has("requirements") || typeof body.requirements !== "string" || !body.requirements.trim()) {
      errors.push("requirements: requerido y debe ser un string no vacío");
    }
  }

  // skills ahora es { roles, habilidades, herramientas } — mismo árbol que HS_SKILLS.
  // No se valida contra el catálogo completo del lado del servidor (igual criterio
  // que cvRouter con el CV del usuario) — solo se valida la forma del objeto.
  if (has("skills")) {
    const skills = body.skills;
    if (typeof skills !== "object" || Array.isArray(skills)) {
      errors.push("skills: debe ser un objeto { roles, habilidades, herramientas }");
    } else {
      for (const branch of SKILL_BRANCHES) {
        if (skills[branch] !== undefined) {
          if (!Array.isArray(skills[branch])) {
            errors.push(`skills.${branch}: debe ser un array`);
          } else if (skills[branch].some((s) => typeof s !== "string")) {
            errors.push(`skills.${branch}: todos los valores deben ser strings`);
          }
        }
      }
    }
  }

  if (!partial || has("experienceLevel")) {
    if (!has("experienceLevel") || typeof body.experienceLevel !== "string") {
      errors.push(`experienceLevel: requerido. Opciones: ${VALID_EXPERIENCE.join(", ")}`);
    } else if (!VALID_EXPERIENCE.includes(body.experienceLevel)) {
      errors.push(`experienceLevel: "${body.experienceLevel}" no es válido. Opciones: ${VALID_EXPERIENCE.join(", ")}`);
    }
  }

  if (!partial || has("modality")) {
    if (!has("modality") || typeof body.modality !== "string") {
      errors.push(`modality: requerido. Opciones: ${VALID_MODALITY.join(", ")}`);
    } else if (!VALID_MODALITY.includes(body.modality)) {
      errors.push(`modality: "${body.modality}" no es válido. Opciones: ${VALID_MODALITY.join(", ")}`);
    }
  }

  if (!partial || has("contractType")) {
    if (!has("contractType") || typeof body.contractType !== "string") {
      errors.push(`contractType: requerido. Opciones: ${VALID_CONTRACT.join(", ")}`);
    } else if (!VALID_CONTRACT.includes(body.contractType)) {
      errors.push(`contractType: "${body.contractType}" no es válido. Opciones: ${VALID_CONTRACT.join(", ")}`);
    }
  }

  if (has("location") && typeof body.location !== "string") {
    errors.push("location: debe ser un string");
  }

  // Solo boolean real: "false" (string) o un objeto no pasan
  if (has("hideCompanyName") && typeof body.hideCompanyName !== "boolean") {
    errors.push("hideCompanyName: debe ser boolean");
  }

  if (has("salaryRange")) {
    const sr = body.salaryRange;
    if (typeof sr !== "object" || Array.isArray(sr)) {
      errors.push("salaryRange: debe ser un objeto { min, max, currency, visible }");
    } else {
      if (sr.min !== undefined && sr.min !== null && sr.min !== "") {
        const min = Number(sr.min);
        if (isNaN(min) || min < 0) errors.push("salaryRange.min: debe ser un número positivo");
      }
      if (sr.max !== undefined && sr.max !== null && sr.max !== "") {
        const max = Number(sr.max);
        if (isNaN(max) || max < 0) errors.push("salaryRange.max: debe ser un número positivo");
      }
      if (sr.min && sr.max && Number(sr.min) > Number(sr.max)) {
        errors.push("salaryRange: min no puede ser mayor que max");
      }
      if (sr.currency && !VALID_CURRENCIES.includes(sr.currency)) {
        errors.push(`salaryRange.currency: opciones válidas → ${VALID_CURRENCIES.join(", ")}`);
      }
      if (sr.visible !== undefined && typeof sr.visible !== "boolean") {
        errors.push("salaryRange.visible: debe ser boolean");
      }
    }
  }

  if (has("closesAt") && body.closesAt !== "") {
    const d = new Date(body.closesAt);
    if (isNaN(d.getTime())) {
      errors.push("closesAt: fecha inválida");
    } else {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (d < today) errors.push("closesAt: la fecha de cierre no puede ser en el pasado");
    }
  }

  return { valid: errors.length === 0, errors };
}

// ─── Vista pública de una vacante ─────────────────────────────────────────────
// Si la empresa eligió publicar como anónima, el nombre y el logo se quitan acá,
// en el servidor: si solo se ocultaran en el front, seguirían viajando en el JSON.
function toPublicVacancy(v) {
  if (!v || v.hideCompanyName !== true) return { ...v, hideCompanyName: false };
  return { ...v, companyName: null, companyLogo: null, hideCompanyName: true };
}

// ─── Cierra automáticamente las vacantes vencidas de una empresa ──────────────
async function autoCloseExpired(uid) {
  try {
    const now = new Date();
    await Vacancy.updateMany(
      {
        publishedBy: uid,
        status:      { $ne: "closed" },
        closesAt:    { $lt: now, $ne: null },
      },
      { $set: { status: "closed" } }
    );
  } catch (err) {
    console.error("autoCloseExpired error:", err.message);
  }
}

// ─── GET /api/public/vacancies ───────────────────────────────────────────────
// Pública — nunca expone applicants ni publishedBy
vacancyRouter.get("/api/public/vacancies", async (req, res) => {
  try {
    const {
      skill,
      experienceLevel,
      modality,
      page  = 1,
      limit = 12,
    } = req.query;

    const parsedPage  = parseInt(page);
    const parsedLimit = parseInt(limit);

    if (isNaN(parsedPage)  || parsedPage  < 1)                   return res.status(400).json({ message: "page debe ser un entero positivo" });
    if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) return res.status(400).json({ message: "limit debe ser entre 1 y 50" });

    const filter = { status: "active" };

    if (skill) {
      if (typeof skill !== "string") return res.status(400).json({ message: "skill debe ser un string" });
      Object.assign(filter, buildSkillFilter(skill));
    }
    if (experienceLevel) filter.experienceLevel = experienceLevel;
    if (modality)        filter.modality        = modality;

    const skip = (parsedPage - 1) * parsedLimit;

    const [vacancies, total] = await Promise.all([
      Vacancy.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .select("-publishedBy -applicants -__v")
        .lean(),
      Vacancy.countDocuments(filter),
    ]);

    res.json({
      data: vacancies.map(toPublicVacancy),
      meta: { total, page: parsedPage, limit: parsedLimit, totalPages: Math.ceil(total / parsedLimit) },
    });
  } catch (err) {
    console.error(esProduccion ? "Error GET /public/vacancies" : `Error GET /public/vacancies: ${err}`);
    res.status(500).json({ message: "Error al obtener vacantes" });
  }
});

// ─── GET /api/skills-list ─────────────────────────────────────────────────────
// Accesible para enterprise Y certificados — lista estática legacy.
// No se usa más para validar vacancy.skills (ver validateVacancyBody).
vacancyRouter.get("/api/skills-list", certifiedMiddleware, async (req, res) => {
  res.json({ skills: IT_SKILLS });
});

// ─── GET /api/vacancies ───────────────────────────────────────────────────────
// Las vacantes de la empresa — con postulantes completos para gestión
vacancyRouter.get("/api/vacancies", enterpriseMiddleware, requireSection("vacancy", "postulados"), async (req, res) => {
  try {
    const {
      status,
      skill,
      experienceLevel,
      page  = 1,
      limit = 10,
    } = req.query;

    const parsedPage  = parseInt(page);
    const parsedLimit = parseInt(limit);

    if (isNaN(parsedPage)  || parsedPage  < 1)                    return res.status(400).json({ message: "page debe ser un entero positivo" });
    if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) return res.status(400).json({ message: "limit debe ser entre 1 y 100" });

    // req.enterprise.uid = la empresa (el dueño), también para sus empleados
    await autoCloseExpired(req.enterprise.uid);

    const filter = { publishedBy: req.enterprise.uid };

    if (status) {
      if (!VALID_STATUS.includes(status)) {
        return res.status(400).json({ message: `status inválido. Opciones: ${VALID_STATUS.join(", ")}` });
      }
      filter.status = status;
    }

    if (experienceLevel) {
      if (!VALID_EXPERIENCE.includes(experienceLevel)) {
        return res.status(400).json({ message: `experienceLevel inválido. Opciones: ${VALID_EXPERIENCE.join(", ")}` });
      }
      filter.experienceLevel = experienceLevel;
    }

    if (skill) {
      if (typeof skill !== "string") return res.status(400).json({ message: "skill debe ser un string" });
      Object.assign(filter, buildSkillFilter(skill));
    }

    const skip = (parsedPage - 1) * parsedLimit;

    const [vacancies, total] = await Promise.all([
      // Sin .select() — la empresa ve sus vacantes completas incluyendo applicants
      Vacancy.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parsedLimit).lean(),
      Vacancy.countDocuments(filter),
    ]);

    res.json({
      data: vacancies,
      meta: { total, page: parsedPage, limit: parsedLimit, totalPages: Math.ceil(total / parsedLimit) },
    });
  } catch (err) {
    console.error(esProduccion ? "Error GET /vacancies" : `Error GET /vacancies: ${err}`);
    res.status(500).json({ message: "Error al obtener vacantes" });
  }
});

// ─── GET /api/vacancy/:id ─────────────────────────────────────────────────────
// Detalle completo — la empresa ve todos los datos de sus postulantes
vacancyRouter.get("/api/vacancy/:id", enterpriseMiddleware, requireSection("vacancy", "postulados"), async (req, res) => {
  try {
    const vacancy = await Vacancy.findOne({
      _id:         req.params.id,
      publishedBy: req.enterprise.uid,
    }).lean();

    if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada" });
    res.json(vacancy);
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error GET /vacancies/:id" : `Error GET /vacancies/:id: ${err}`);
    res.status(500).json({ message: "Error al obtener la vacante" });
  }
});

// ─── POST /api/vacancy ────────────────────────────────────────────────────────
vacancyRouter.post("/api/vacancy", enterpriseMiddleware, requireSection("vacancy"), async (req, res) => {
  try {
    // Plan, cupo, nombre y logo del DUEÑO, leídos en vivo de Firebase: el token
    // puede tener el cupo de hace una hora (se podía pasar del límite con un
    // token viejo) y los empleados no tienen plan propio.
    const ownerUid   = req.enterprise.uid;
    const ownerRecord = await auth.getUser(ownerUid);
    const claims     = ownerRecord.customClaims || {};
    const plan       = claims.enterprisePlan       ?? null;
    const expiryStr  = claims.enterprisePlanExpiry ?? null;
    const limit      = claims.vacancyLimit         ?? null;
    const used       = claims.vacanciesUsed        ?? 0;

    if (!plan || !expiryStr) {
      return res.status(403).json({
        message: "SIN_PLAN_B2B_ACTIVO",
        detail:  "Necesitás un plan B2B activo para publicar vacantes.",
        code:    "NO_ACTIVE_B2B_PLAN",
      });
    }

    if (new Date(expiryStr) <= new Date()) {
      return res.status(403).json({
        message: "PLAN_B2B_VENCIDO",
        detail:  "Tu plan B2B venció. Renovalo para seguir publicando vacantes.",
        code:    "B2B_PLAN_EXPIRED",
      });
    }

    if (limit !== null && used >= limit) {
      return res.status(403).json({
        message: "LÍMITE_DE_PUBLICACIONES_ALCANZADO",
        detail:  `Tu plan ${plan.toUpperCase()} permite hasta ${limit} publicaciones. Ya usaste las ${used}.`,
        code:    "VACANCY_LIMIT_REACHED",
        limit,
        used,
      });
    }

    const { valid, errors } = validateVacancyBody(req.body, false);
    if (!valid) return res.status(400).json({ message: "Error de validación", errors });

    const {
      title, description, requirements, skills,
      experienceLevel, modality, contractType,
      location, salaryRange, closesAt, hideCompanyName,
    } = req.body;

    const vacancy = new Vacancy({
      title:        title.trim(),
      description:  description.trim(),
      requirements: requirements.trim(),
      skills:       skills || { roles: [], habilidades: [], herramientas: [] },
      experienceLevel,
      modality,
      contractType,
      location:     location?.trim() || "Remoto",
      salaryRange:  salaryRange || { min: null, max: null, currency: "USD", visible: true },
      closesAt:     closesAt || null,
      publishedBy:  ownerUid,
      companyName:  claims.companyName || null,
      companyLogo:  claims.companyLogo || null,
      hideCompanyName: hideCompanyName === true,
    });

    const saved = await vacancy.save();

    // Incrementar vacanciesUsed en Firebase si hay límite
    if (limit !== null) {
      const userRecord    = await auth.getUser(ownerUid);
      const currentClaims = userRecord.customClaims || {};
      await auth.setCustomUserClaims(ownerUid, {
        ...currentClaims,
        vacanciesUsed: (currentClaims.vacanciesUsed ?? 0) + 1,
      });
      enterpriseMiddleware.invalidateOwnerCache(ownerUid);
    }

    res.status(201).json({ message: "Vacante creada exitosamente", data: saved });
  } catch (err) {
    if (err.name === "ValidationError") {
      const errors = Object.values(err.errors).map((e) => e.message);
      return res.status(400).json({ message: "Error de validación en modelo", errors });
    }
    console.error(esProduccion ? "Error POST /vacancies" : `Error POST /vacancies: ${err}`);
    res.status(500).json({ message: "Error al crear la vacante" });
  }
});

// ─── PUT /api/vacancy/:id ─────────────────────────────────────────────────────
vacancyRouter.put("/api/vacancy/:id", enterpriseMiddleware, requireSection("vacancy"), async (req, res) => {
  try {
    const { valid, errors } = validateVacancyBody(req.body, true);
    if (!valid) return res.status(400).json({ message: "Error de validación", errors });

    const EDITABLE_FIELDS = [
      "title", "description", "requirements", "skills",
      "experienceLevel", "modality", "contractType",
      "location", "salaryRange", "closesAt", "hideCompanyName",
    ];

    const updates = {};
    EDITABLE_FIELDS.forEach((field) => {
      if (req.body[field] !== undefined) {
        updates[field] = typeof req.body[field] === "string"
          ? req.body[field].trim()
          : req.body[field];
      }
    });

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: "No se enviaron campos para actualizar" });
    }

    const updated = await Vacancy.findOneAndUpdate(
      { _id: req.params.id, publishedBy: req.enterprise.uid },
      { $set: updates },
      { returnDocument: "after", runValidators: true }
    );

    if (!updated) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });
    res.json({ message: "Vacante actualizada", data: updated });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    if (err.name === "ValidationError") {
      const errors = Object.values(err.errors).map((e) => e.message);
      return res.status(400).json({ message: "Error de validación en modelo", errors });
    }
    console.error(esProduccion ? "Error PUT /vacancies/:id" : `Error PUT /vacancies/:id: ${err}`);
    res.status(500).json({ message: "Error al actualizar la vacante" });
  }
});

// ─── PATCH /api/vacancy/:id/status ───────────────────────────────────────────
vacancyRouter.patch("/api/vacancy/:id/status", enterpriseMiddleware, requireSection("vacancy"), async (req, res) => {
  try {
    const { status } = req.body;

    if (!status)                     return res.status(400).json({ message: "status es requerido" });
    if (typeof status !== "string")  return res.status(400).json({ message: "status debe ser un string" });
    if (!VALID_STATUS.includes(status)) {
      return res.status(400).json({ message: `status inválido. Opciones: ${VALID_STATUS.join(", ")}` });
    }

    if (status === "active") {
      const vacancy = await Vacancy.findOne({ _id: req.params.id, publishedBy: req.enterprise.uid });
      if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });
      if (vacancy.closesAt && new Date(vacancy.closesAt) < new Date()) {
        return res.status(400).json({ message: "No se puede reactivar una vacante con fecha de cierre vencida" });
      }
    }

    const updated = await Vacancy.findOneAndUpdate(
      { _id: req.params.id, publishedBy: req.enterprise.uid },
      { $set: { status } },
      { returnDocument: "after" }
    );

    if (!updated) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });
    res.json({ message: `Estado cambiado a "${status}"`, data: updated });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error PATCH /status" : `Error PATCH /status: ${err}`);
    res.status(500).json({ message: "Error al cambiar estado" });
  }
});


const REQUIRE_CERTIFICATION =  false; // Cambiar a true si se requiere certificación para aplicar a vacantes
const applyGuard = REQUIRE_CERTIFICATION ? certifiedMiddleware : authMiddleware;
// ─── GET /api/user/applications ──────────────────────────────────────────────
vacancyRouter.get("/api/user/applications", applyGuard, async (req, res) => {
  try {
    const vacancies = await Vacancy.find(
      { "applicants.userId": req.user.uid },
      { _id: 1, title: 1, "applicants.$": 1 }
    ).lean();

    const applications = vacancies.map((v) => ({
      vacancyId: v._id,
      title:     v.title,
      status:    v.applicants?.[0]?.status   ?? "pending",
      appliedAt: v.applicants?.[0]?.appliedAt ?? null,
    }));

    res.json({ data: applications });
  } catch (err) {
    console.error(esProduccion ? "Error GET /user/applications" : `Error GET /user/applications: ${err}`);
    res.status(500).json({ message: "Error al obtener postulaciones" });
  }
});

// ─── PATCH /api/vacancy/:id/applicants ───────────────────────────────────────
vacancyRouter.patch("/api/vacancy/:id/applicants", applyGuard, async (req, res) => {
  try {
    const userId      = req.user.uid;
    const { consent } = req.body;

    if (!consent) {
      return res.status(400).json({ message: "Se requiere consentimiento para compartir datos personales" });
    }

    const cv = await CV.findOne({ userId }).lean();
    if (!cv) {
      return res.status(400).json({ message: "CV_REQUIRED", detail: "Debés crear tu CV antes de postularte" });
    }

    const vacancy = await Vacancy.findById(req.params.id);
    if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada" });
    if (vacancy.status !== "active") {
      return res.status(400).json({ message: "No se puede aplicar a una vacante que no está activa" });
    }

    const yaAplico = vacancy.applicants.some((a) => a.userId === userId.trim());
    if (yaAplico) {
      return res.status(409).json({ message: "El usuario ya aplicó a esta vacante" });
    }

    const updated = await Vacancy.findByIdAndUpdate(
      req.params.id,
      {
        $push: {
          applicants: {
            userId:         userId.trim(),
            applicantName:  [cv.personalInfo?.firstName, cv.personalInfo?.lastName].filter(Boolean).join(" ") || "",
            applicantEmail: cv.personalInfo?.email || "",
            applicantPhone: cv.personalInfo?.phone || "",
            status:         "pending",
            appliedAt:      new Date(),
          }
        }
      },
      { returnDocument: "after" }
    );

    const applicantName = [cv.personalInfo?.firstName, cv.personalInfo?.lastName].filter(Boolean).join(" ") || userId;
    notifyNewApplicant(vacancy._id.toString(), vacancy.title, userId.trim(), applicantName, vacancy.publishedBy);

    res.json({ message: "Aplicante registrado", applicantsCount: updated.applicants.length });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error PATCH /applicants" : `Error PATCH /applicants: ${err}`);
    res.status(500).json({ message: "Error al registrar aplicante" });
  }
});

// ─── PATCH /api/vacancy/:id/applicants/:userId/status ────────────────────────
vacancyRouter.patch("/api/vacancy/:id/applicants/:userId/status", enterpriseMiddleware, requireSection("postulados"), async (req, res) => {
  try {
    const { status } = req.body;
    const VALID_APPLICANT_STATUS = ["pending", "cv_read", "filter_1", "filter_2", "filter_3", "contact", "hired", "rejected"];

    if (!status) return res.status(400).json({ message: "status es requerido" });
    if (!VALID_APPLICANT_STATUS.includes(status)) {
      return res.status(400).json({ message: `status inválido. Opciones: ${VALID_APPLICANT_STATUS.join(", ")}` });
    }

    const vacancy = await Vacancy.findOne({ _id: req.params.id, publishedBy: req.enterprise.uid });
    if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });

    const applicant = vacancy.applicants.find((a) => a.userId === req.params.userId);
    if (!applicant) return res.status(404).json({ message: "Postulante no encontrado en esta vacante" });

    const updated = await Vacancy.findOneAndUpdate(
      { _id: req.params.id, "applicants.userId": req.params.userId },
      { $set: { "applicants.$.status": status } },
      { returnDocument: "after" }
    );

    // companyName y companyLogo desde la vacante en DB — no desde las claims.
    // Si la vacante es anónima, tampoco viajan en la notificación al postulante.
    const anonymous = vacancy.hideCompanyName === true;
    notifyUser(req.params.userId, {
      type:            "application_status",
      vacancyId:       vacancy._id.toString(),
      vacancyTitle:    vacancy.title,
      companyName:     anonymous ? null : vacancy.companyName || null,
      companyLogo:     anonymous ? null : vacancy.companyLogo || null,
      hideCompanyName: anonymous,
      status,
    });

    res.json({ message: `Estado actualizado a "${status}"`, data: updated });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error PATCH /applicants/status" : `Error PATCH /applicants/status: ${err}`);
    res.status(500).json({ message: "Error al actualizar estado del postulante" });
  }
});

// ─── DELETE /api/vacancy/:id/applicants/:userId ───────────────────────────────
vacancyRouter.delete("/api/vacancy/:id/applicants/:userId", enterpriseMiddleware, requireSection("postulados"), async (req, res) => {
  try {
    const vacancy = await Vacancy.findOne({ _id: req.params.id, publishedBy: req.enterprise.uid });
    if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });

    const exists = vacancy.applicants.some((a) => a.userId === req.params.userId);
    if (!exists) return res.status(404).json({ message: "Postulante no encontrado" });

    await Vacancy.findByIdAndUpdate(
      req.params.id,
      { $pull: { applicants: { userId: req.params.userId } } }
    );

    res.json({ message: "Postulante eliminado correctamente" });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error DELETE /applicants/:userId" : `Error DELETE /applicants/:userId: ${err}`);
    res.status(500).json({ message: "Error al eliminar postulante" });
  }
});

// ─── GET /api/user/notifications/stream ──────────────────────────────────────
vacancyRouter.get("/api/user/notifications/stream", certifiedMiddleware, userSseHandler);

// ─── DELETE /api/vacancy/:id ──────────────────────────────────────────────────
vacancyRouter.delete("/api/vacancy/:id", enterpriseMiddleware, requireSection("vacancy"), async (req, res) => {
  try {
    const deleted = await Vacancy.findOneAndDelete({
      _id:         req.params.id,
      publishedBy: req.enterprise.uid,
    });

    if (!deleted) return res.status(404).json({ message: "Vacante no encontrada o no autorizado" });

    // Recuperar cupo si el plan tiene límite — en la cuenta del DUEÑO, leída en vivo
    const ownerUid = req.enterprise.uid;
    try {
      const userRecord    = await auth.getUser(ownerUid);
      const currentClaims = userRecord.customClaims || {};
      const limit         = currentClaims.vacancyLimit ?? null;
      if (limit !== null) {
        const currentUsed = currentClaims.vacanciesUsed ?? 0;
        await auth.setCustomUserClaims(ownerUid, {
          ...currentClaims,
          vacanciesUsed: Math.max(0, currentUsed - 1),
        });
        enterpriseMiddleware.invalidateOwnerCache(ownerUid);
      }
    } catch (claimErr) {
      console.error("Error actualizando vacanciesUsed:", claimErr.message);
    }

    res.json({ message: "Vacante eliminada correctamente" });
  } catch (err) {
    if (err.name === "CastError") return res.status(400).json({ message: "ID inválido" });
    console.error(esProduccion ? "Error DELETE /vacancies/:id" : `Error DELETE /vacancies/:id: ${err}`);
    res.status(500).json({ message: "Error al eliminar la vacante" });
  }
});

// ─── GET /api/user/vacancy/:id ────────────────────────────────────────────────
// Una vacante por ID, para el enlace directo /vacantes/:id. Solo con sesión.
// Inexistente, cerrada, vencida o con ID mal formado → siempre el mismo 404.
vacancyRouter.get("/api/user/vacancy/:id", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const notFound = () => res.status(404).json({ message: "La vacante ya no está disponible" });

    if (!/^[a-f\d]{24}$/i.test(id)) return notFound();

    // closesAt se guarda a las 00:00: se cuenta el día de cierre completo,
    // igual que el "Cierra hoy" de JobBoard
    const limit = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const vacancy = await Vacancy.findOne({
      _id:    id,
      status: "active",
      $or:    [{ closesAt: null }, { closesAt: { $gt: limit } }],
    })
      .select("-publishedBy -applicants -__v")
      .lean();

    if (!vacancy) return notFound();

    res.json({ data: toPublicVacancy(vacancy) });
  } catch (err) {
    console.error(esProduccion ? "Error GET /user/vacancy/:id" : `Error GET /user/vacancy/:id: ${err}`);
    res.status(500).json({ message: "Error al obtener la vacante" });
  }
});

// ─── ADMIN: métricas de vacantes ──────────────────────────────────────────────
const APPLICANT_STATUSES = Vacancy.schema.path("applicants").schema.path("status").enumValues;

// Situación real de la publicación. autoCloseExpired solo corre cuando la empresa
// entra a su panel, así que una vencida puede seguir como "active" en la base.
// El día de cierre cuenta completo, igual que en GET /api/user/vacancy/:id.
function getVacancyState(v) {
  if (v.status !== "active") return v.status; // "paused" | "closed"
  const limit = Date.now() - 24 * 60 * 60 * 1000;
  return v.closesAt && new Date(v.closesAt).getTime() <= limit ? "expired" : "active";
}

// ─── GET /admin/vacancies/metrics ─────────────────────────────────────────────
// Todas las publicaciones con la cantidad de postulados por estado.
// Solo números: los datos personales se piden aparte, al abrir una publicación.
vacancyRouter.get("/admin/vacancies/metrics", adminMiddleware, async (req, res) => {
  try {
    const vacancies = await Vacancy.find({})
      .select("title companyName hideCompanyName status createdAt closesAt modality experienceLevel applicants.status")
      .lean();

    const data = vacancies
      .map((v) => {
        const counts = Object.fromEntries(APPLICANT_STATUSES.map((s) => [s, 0]));
        const applicants = v.applicants ?? [];
        applicants.forEach((a) => {
          counts[APPLICANT_STATUSES.includes(a.status) ? a.status : "pending"] += 1;
        });
        return {
          id:              v._id,
          title:           v.title,
          companyName:     v.companyName ?? null,
          hideCompanyName: v.hideCompanyName === true,
          state:           getVacancyState(v),
          modality:        v.modality,
          experienceLevel: v.experienceLevel,
          createdAt:       v.createdAt ?? null,
          closesAt:        v.closesAt ?? null,
          total:           applicants.length,
          counts,
        };
      })
      .sort((a, b) => new Date(b.createdAt ?? 0) - new Date(a.createdAt ?? 0));

    res.set("Cache-Control", "no-store");
    res.json({ data });
  } catch (err) {
    console.error(esProduccion ? "Error GET /admin/vacancies/metrics" : `Error GET /admin/vacancies/metrics: ${err}`);
    res.status(500).json({ message: "Error al obtener las métricas de vacantes" });
  }
});

// ─── GET /admin/vacancies/:id/applicants ──────────────────────────────────────
// Postulados de una publicación. Sin teléfono: no hace falta para las métricas.
vacancyRouter.get("/admin/vacancies/:id/applicants", adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ message: "ID inválido" });

    const vacancy = await Vacancy.findById(id)
      .select("applicants.userId applicants.applicantName applicants.applicantEmail applicants.status applicants.appliedAt")
      .lean();
    if (!vacancy) return res.status(404).json({ message: "Vacante no encontrada" });

    const data = (vacancy.applicants ?? [])
      .map((a) => ({
        userId:    a.userId,
        name:      a.applicantName  || "",
        email:     a.applicantEmail || "",
        status:    APPLICANT_STATUSES.includes(a.status) ? a.status : "pending",
        appliedAt: a.appliedAt ?? null,
      }))
      .sort((a, b) => new Date(b.appliedAt ?? 0) - new Date(a.appliedAt ?? 0));

    res.set("Cache-Control", "no-store");
    res.json({ data });
  } catch (err) {
    console.error(esProduccion ? "Error GET /admin/vacancies/:id/applicants" : `Error GET /admin/vacancies/:id/applicants: ${err}`);
    res.status(500).json({ message: "Error al obtener los postulados" });
  }
});

module.exports = vacancyRouter;