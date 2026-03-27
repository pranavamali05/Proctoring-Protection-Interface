const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const mongoose = require("mongoose");
const fs = require("fs");
const os = require("os");
const session = require("express-session");
const bcrypt = require("bcrypt");
const { spawn } = require("child_process");

const collection = require("./config");
const Question = require("./questions");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use(session({
    secret: "super-secure-exam-secret",
    resave: false,
    saveUninitialized: true
}));

let isGlobalExamLive = false;

const requireAuth = (req, res, next) => {
    if (req.session.username) next();
    else res.status(401).send("Please log in first.");
};

const requireAdmin = (req, res, next) => {
    if (req.session.username && req.session.role === 'admin') {
        next();
    } else {
        res.status(403).send("Access Denied: You must be an Admin to see this.");
    }
};

app.get("/", (req, res) => res.render("login"));

app.post("/login", async (req, res) => {
    try {
        const user = await collection.findOne({ name: req.body.username });
        if (!user) return res.send("User invalid");

        const isPasswordMatch = await bcrypt.compare(req.body.password, user.password);
        if (isPasswordMatch) {
            req.session.username = user.name;
            req.session.role = user.role;

            if (user.role === 'admin') res.redirect("/admin/dashboard");
            else res.redirect("/student/dashboard");
        } else {
            res.send("Wrong password");
        }
    } catch (err) { res.send("Error occurred during login"); }
});

app.get("/logout", (req, res) => {
    req.session.destroy();
    res.redirect("/");
});

app.get("/admin/dashboard", requireAuth, requireAdmin, async (req, res) => {
    try {
        const students = await collection.find({ role: 'student' });
        const questions = await Question.find();
        res.render("admin-dashboard", { students, questions, isGlobalExamLive });
    } catch (err) { res.send("Error loading dashboard"); }
});

app.post("/admin/add-student", requireAuth, requireAdmin, async (req, res) => {
    try {
        const hashedPassword = await bcrypt.hash(req.body.password, 10);
        const newStudent = new collection({
            name: req.body.username,
            password: hashedPassword,
            role: 'student',
            examStatus: 'waiting',
            warnings: 0
        });
        await newStudent.save();
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error adding student."); }
});

app.post("/admin/delete-student", requireAuth, requireAdmin, async (req, res) => {
    try {
        await collection.findByIdAndDelete(req.body.studentId);
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error deleting student."); }
});

app.post("/admin/reset-student", requireAuth, requireAdmin, async (req, res) => {
    try {
        const studentId = req.body.studentId;
        const student = await collection.findById(studentId);

        if (student) {
            const newStatus = isGlobalExamLive ? 'pending' : 'waiting';

            await collection.findByIdAndUpdate(studentId, {
                $set: {
                    examStatus: newStatus,
                    warnings: 0
                },
                $unset: { assignedQuestion: "" }
            });

            io.to(student.name).emit("clear-timer-memory", { studentName: student.name });

            io.to(student.name).emit("force-logout");

            if (isGlobalExamLive) {
                io.to(student.name).emit("exam-is-live");
            }

            console.log(` Student ${student.name} fully reset and session cleared.`);
        }
        res.redirect("/admin/dashboard");
    } catch (err) { 
        res.send("Error resetting student."); 
    }
});

app.post("/admin/add-question", requireAuth, requireAdmin, async (req, res) => {
    try {
        const newQuestion = new Question({ text: req.body.questionText });
        await newQuestion.save();
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error adding question."); }
});

app.post("/admin/delete-question", requireAuth, requireAdmin, async (req, res) => {
    try {
        await Question.findByIdAndDelete(req.body.questionId);
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error deleting question."); }
});

app.post("/admin/block-student", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { studentId } = req.body;
        const student = await collection.findByIdAndUpdate(studentId, {
            $set: { examStatus: 'locked' }
        });

        if (student) {
            io.to(student.name).emit("exam-is-locked");
            console.log(`Student ${student.name} manually blocked.`);
        }
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error blocking student."); }
});

app.post("/admin/reset-all", requireAuth, requireAdmin, async (req, res) => {
    try {
        const newStatus = isGlobalExamLive ? 'pending' : 'waiting';

        await collection.updateMany(
            { role: 'student' },
            {
                $set: { examStatus: newStatus, warnings: 0 },
                $unset: { assignedQuestion: "" }
            }
        );

        io.emit("clear-timer-memory-all");
        console.log("All students reset.");
        res.redirect("/admin/dashboard");
    } catch (err) { res.send("Error resetting all students."); }
});

app.post("/admin/toggle-exam", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { action } = req.body;

        if (!action) return res.status(400).json({ success: false, message: "No action provided" });

        if (action === 'unlock') {
            await collection.updateMany(
                { role: "student", examStatus: "waiting" },
                { $set: { examStatus: "pending" } }
            );
            isGlobalExamLive = true;
            io.emit("exam-is-live");
            return res.json({ success: true, message: "Exam Unlocked!" });

        } else if (action === 'lock') {
            await collection.updateMany(
                { role: "student", examStatus: "pending" },
                { $set: { examStatus: "waiting" } }
            );
            isGlobalExamLive = false;
            io.emit("exam-is-locked");
            return res.json({ success: true, message: "Exam Locked!" });
        }
    } catch (err) {
        console.error("🚨 Error in toggle-exam:", err);
        return res.status(500).json({ success: false, message: `Server error: ${err.message}` });
    }
});

app.get("/test", requireAuth, async (req, res) => {
    try {
        if (req.session.role !== 'student') return res.status(403).send("Admins cannot take the test.");

        const user = await collection.findOne({ name: req.session.username });

        if (user.examStatus === 'locked') return res.send("<h1 style='text-align:center; color:red; margin-top:20%;'>ACCESS DENIED: Your exam is locked.</h1>");
        if (user.examStatus === 'completed') return res.send("<h1 style='text-align:center; color:green; margin-top:20%;'>You have already completed your exam.</h1>");

        let questionText = "No questions available.";

        if (user.assignedQuestion && user.assignedQuestion !== null) {
            questionText = user.assignedQuestion;
        } else {
            const randomQuestion = await Question.aggregate([{ $sample: { size: 1 } }]);
            if (randomQuestion.length) {
                questionText = randomQuestion[0].text;
                await collection.findOneAndUpdate(
                    { name: req.session.username },
                    { $set: { assignedQuestion: questionText } }
                );
            }
        }

        res.render("home", {
            studentName: req.session.username,
            question: questionText,
            examStatus: user.examStatus
        });
    } catch (err) { res.send("Error loading test"); }
});

app.get("/student/dashboard", requireAuth, async (req, res) => {
    try {
        if (req.session.role !== 'student') return res.status(403).send("Unauthorized");
        const user = await collection.findOne({ name: req.session.username });
        res.render("student-dashboard", { student: user });
    } catch (err) { res.send("Error loading dashboard"); }
});

app.post("/student/change-password", requireAuth, async (req, res) => {
    try {
        if (req.session.role !== 'student') return res.status(403).send("Unauthorized");

        const { currentPassword, newPassword } = req.body;
        const user = await collection.findOne({ name: req.session.username });

        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) return res.send("<script>alert('Current password incorrect.'); window.location.href='/student/dashboard';</script>");

        user.password = await bcrypt.hash(newPassword, 10);
        await user.save();
        res.send("<script>alert('Password updated successfully.'); window.location.href='/student/dashboard';</script>");
    } catch (err) { res.send("Error updating password."); }
});

app.post("/record-warning", requireAuth, async (req, res) => {
    try {
        if (req.session.role !== 'student') return res.status(403).json({ error: "Unauthorized" });

        const user = await collection.findOne({ name: req.session.username });
        user.warnings += 1;
        let isLocked = false;
        
        if (user.warnings >= 20) {
            user.examStatus = 'locked';
            isLocked = true;
        }
        await user.save();

        io.emit("admin-update-student", {
            studentName: user.name,
            warnings: user.warnings,
            status: user.examStatus
        });

        res.json({ success: true, warnings: user.warnings, locked: isLocked });
    } catch (err) { res.status(500).json({ error: "Server error" }); }
});

app.post("/submit-code", requireAuth, async (req, res) => {
    try {
        if (req.session.role !== 'student') return res.status(403).json({ success: false, message: "Unauthorized" });

        const { code } = req.body;
        const sanitizedUsername = req.session.username.replace(/[^a-zA-Z0-9_-]/g, "");
        const desktopPath = path.join(os.homedir(), "Desktop", `${sanitizedUsername}.txt`);

        fs.writeFileSync(desktopPath, code, "utf8");
        await collection.findOneAndUpdate({ name: req.session.username }, { examStatus: 'completed' });

        res.json({ success: true, message: `Code saved successfully!` });
    } catch (error) { res.status(500).json({ success: false, message: "Error saving file." }); }
});

const processes = {};

io.on("connection", (socket) => {
    
    socket.on("join-private-room", (username) => {
        socket.join(username);
        console.log(` Private room connected: ${username}`);
    });

    socket.on("run", async ({ code, lang }) => {
        if (processes[socket.id]) {
            processes[socket.id].kill();
            delete processes[socket.id];
        }

        try {
            if (lang === "Python") {
                const fileName = `temp_${socket.id}.py`;
                const filePath = path.join(__dirname, fileName);
                const absolutePath = path.resolve(filePath);

                fs.writeFileSync(filePath, code);

                const pythonProcess = spawn("docker", [
                    "run", "--rm", "-i",
                    "--network", "none",
                    "--memory", "128m",
                    "--cpus", "0.5",
                    "--read-only",
                    "-v", `${absolutePath}:/app/code.py:ro`,
                    "python:3.10-slim",
                    "python", "-B", "/app/code.py"
                ]);

                processes[socket.id] = pythonProcess;
                handleProcess(pythonProcess, socket, [filePath]);

            } else if (lang === "Cpp") {
                const fileName = `temp_${socket.id}.cpp`;
                const filePath = path.join(__dirname, fileName);
                const absolutePath = path.resolve(filePath);
                
                fs.writeFileSync(filePath, code);

                const cppProcess = spawn("docker", [
                    "run", "--rm", "-i",
                    "--network", "none",
                    "--memory", "256m",   
                    "--cpus", "0.5",      
                    "--read-only",        
                    "--tmpfs", "/tmp:exec",
                    "-v", `${absolutePath}:/src/code.cpp:ro`, 
                    "gcc:latest",
                    "sh", "-c", "g++ /src/code.cpp -o /tmp/a.out && /tmp/a.out"
                ]);

                processes[socket.id] = cppProcess;
                handleProcess(cppProcess, socket, [filePath]);

            } else if (lang === "Java") {
                const dirPath = path.join(__dirname, `tempDir_${socket.id}`);
                if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath);
                
                const filePath = path.join(dirPath, "Main.java");
                const absolutePath = path.resolve(filePath);
                
                fs.writeFileSync(filePath, code);

                const javaProcess = spawn("docker", [
                    "run", "--rm", "-i",
                    "--network", "none",
                    "--memory", "256m",   
                    "--cpus", "0.5",
                    "--read-only",
                    "--tmpfs", "/tmp",    
                    "-v", `${absolutePath}:/src/Main.java:ro`,
                    "eclipse-temurin:17-jdk", 
                    "sh", "-c", "javac -d /tmp /src/Main.java && java -cp /tmp Main"
                ]);

                processes[socket.id] = javaProcess;
                handleProcess(javaProcess, socket, [dirPath]); 
            }
            
        } catch (err) {
            socket.emit("output", `\r\nServer Error: ${err.message}`);
            console.error("Execution setup error:", err);
        }
    });

    socket.on("input", (data) => {
        const process = processes[socket.id];
        if (process) process.stdin.write(data);
    });

    socket.on("disconnect", () => {
        if (processes[socket.id]) {
            processes[socket.id].kill();
            delete processes[socket.id];
        }

        const pyPath = path.join(__dirname, `temp_${socket.id}.py`);
        const cppPath = path.join(__dirname, `temp_${socket.id}.cpp`);
        const javaDir = path.join(__dirname, `tempDir_${socket.id}`);
        
        if (fs.existsSync(pyPath)) fs.unlinkSync(pyPath);
        if (fs.existsSync(cppPath)) fs.unlinkSync(cppPath);
        if (fs.existsSync(javaDir)) fs.rmSync(javaDir, { recursive: true, force: true });
    });
});

function handleProcess(process, socket, pathsToClean = []) {
    const timeout = setTimeout(() => {
        socket.emit("output", "\r\n\r\n[SYSTEM WARNING] Time limit exceeded (10s). Infinite loop detected?");
        process.kill();
    }, 10000);

    process.stdout.on("data", (data) => socket.emit("output", data.toString()));
    process.stderr.on("data", (data) => socket.emit("output", data.toString()));

    process.on("close", (code) => {
        clearTimeout(timeout);
        const codeMsg = (code === 137) ? "137 (OOM/Killed by Sandbox Limits)" : code;
        socket.emit("output", `\r\n\r\n[Process exited with code ${codeMsg}]`);
        delete processes[socket.id];

        pathsToClean.forEach(cleanPath => {
            if (fs.existsSync(cleanPath)) {
                try { fs.rmSync(cleanPath, { recursive: true, force: true }); }
                catch (err) { console.error(`Failed to delete temp path ${cleanPath}:`, err); }
            }
        });
    });
}

const port = 5000;
server.listen(port, () => console.log(`Server running on port ${port}`));

mongoose.connect("mongodb://localhost:27017/PBL_Final")
    .then(() => console.log("Database Connected"))
    .catch(err => console.log("Database Not Connected", err));