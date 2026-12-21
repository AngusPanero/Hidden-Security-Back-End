require("dotenv").config()
const express = require("express")
const cors = require("cors")
const { urlencoded } = require("body-parser")
const cookieParser = require("cookie-parser")
const dbConnection = require("./config/mongoose")
const authRouter = require("./routes/authRouter")
const mailRouter = require("./nodemailer/nodemailer")
const paymentsRouter = require("./routes/paymentRoutes")
const firebaseRouter = require("./routes/firebaseRouter")
const cartRouter = require("./routes/cartRouter")
const vacancyRouter = require("./routes/vacancyRouter")
const cvRouter = require("./routes/cvRouter")
const usersDatabaseRouter = require("./routes/usersDatabaseRouter")
const notificationRouter = require("./routes/notificationRouter")
const certificationRouter = require("./routes/certificationRouter")
const corporativeMailingRouter = require("./routes/corporativeMailingRouter")
const adminClaimsRouter = require("./routes/adminClaimsRoutes")
const refreshClaimsRouter = require("./routes/refreshClaimsRouter")
const enterpriseTeamRouter = require("./routes/enterpriseTeamRouter")
const adminMiddleware = require("./middleware/adminMiddleware")
const enterpriseMiddleware = require("./middleware/enterpriseMiddleware")
const certifiedMiddleware = require("./middleware/certificatedMiddleware")
const authMiddleware = require("./middleware/authMiddleware")
const { statusRoute, maintenanceGuard } = require("./middleware/maintenance")
const { sseHandler } = require("./sseManager/sseManajer")
const { applicantSseHandler } = require("./sseManager/sseApplicants")
const { userSseHandler } = require("./sseManager/sseUserNotifications")
const courseRouter = require("./routes/courseRouter")
const { publicCertificateRouter } = require("./routes/publicCertificateRouter")
const learningProgressRouter = require("./routes/learningProgressRouter")
const presenceRouter = require("./routes/presenceRouter")
const externalCoursesRouter = require("./externalCourses/_core/externalCoursesRouter")
const partnerPoolRouter = require("./externalCourses/_core/partnerPoolRouter")
const { loadCourses } = require("./externalCourses/_core/registry/courseRegistry");

const app = express()
const PORT = process.env.PORT

app.set('trust proxy', 1); // Para el Rate Limiter

dbConnection()
    .then(() => loadCourses())
    .then((r) => r && r.skipped && r.skipped.forEach((s) => console.warn("[externalCourses] salteado:", s.reason || s)))
    .catch((err) => console.error("[startup]", err.message));

app.use(cors({
    origin: [ `${process.env.LOCAL_LINK}`, `${process.env.LOCAL_HOST_MOBILE}`, `${process.env.API_BACKEND_URL}`, `${process.env.FRONT_END}`, `${process.env.FRONT_END_WWW}`, `${process.env.LOCAL_HOST}`].filter(Boolean),
    methods: [ "GET", "POST", "PUT", "PATCH", "DELETE" ],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}))

app.get("/api/status", statusRoute)
app.use(maintenanceGuard)

app.use(urlencoded({ extended: true }))
app.use(express.json())
app.use(cookieParser())

app.get("/api/payments/stream", adminMiddleware, sseHandler);
// Avisos de postulaciones: el dueño y los empleados con la pestaña "Postulados"
app.get("/api/vacancy/applicants/stream", enterpriseMiddleware, enterpriseMiddleware.requireSection("postulados"), applicantSseHandler);

const REQUIRE_CERTIFICATION = false; // Cambiar a true si se requiere certificación para aplicar a vacantes
const applyGuard = REQUIRE_CERTIFICATION ? certifiedMiddleware : authMiddleware;

app.get("/api/user/notifications/stream", applyGuard, userSseHandler);

app.use(cvRouter)
app.use(authRouter)
app.use(mailRouter)
app.use(paymentsRouter)
app.use(firebaseRouter)
app.use(cartRouter)
app.use(vacancyRouter)
app.use(courseRouter)
app.use(usersDatabaseRouter)
app.use(notificationRouter)
app.use(certificationRouter);
app.use(corporativeMailingRouter);
app.use(adminClaimsRouter);
app.use(refreshClaimsRouter);
app.use(enterpriseTeamRouter);
app.use(publicCertificateRouter);
app.use(learningProgressRouter)
app.use(presenceRouter)
app.use(externalCoursesRouter);
app.use(partnerPoolRouter);

// 404 con status 404 (antes respondía 200: un escáner veía todas las rutas como existentes)
app.use((req, res) => {
    res.status(404).send(`<h1>404 - Not Found</h1>`)
})

app.listen(PORT, "0.0.0.0", (req, res) => {
    console.log(`Server listening🟢`)
})