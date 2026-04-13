const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const mongoose = require("mongoose");
const fs = require("fs");
const os = require("os");
const session = require("express-session");
const bcrypt = require("bcrypt");
const { spawn, exec } = require("child_process"); // Combined imports
const mysql = require('mysql2');

const mlSessions = {}; // Stores the persistent Docker Jupyter kernels
const processes = {};  // Stores standard execution processes

// Configure this to match your XAMPP or local MySQL setup
const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',        // Default XAMPP user
    password: '',        
    multipleStatements: true, 
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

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
            // 👇 Removed 'role' filter, added logging
            const result = await collection.updateMany(
                { examStatus: "waiting" },
                { $set: { examStatus: "pending" } }
            );
            console.log(`🔓 UNLOCK: Changed ${result.modifiedCount} students from waiting to pending.`);

            isGlobalExamLive = true;
            io.emit("exam-is-live");
            return res.json({ success: true, message: "Exam Unlocked!" });

        } else if (action === 'lock') {
            // 👇 Removed 'role' filter, added logging
            const result = await collection.updateMany(
                { examStatus: "pending" },
                { $set: { examStatus: "waiting" } }
            );
            console.log(`🔒 LOCK: Changed ${result.modifiedCount} students from pending to waiting.`);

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
            
            else if (lang === "SQL") {
                if (!code || code.trim() === "") {
                    socket.emit("output", "\r\n[Please enter some SQL commands.]");
                    return;
                }

                pool.query(code, (scriptErr, results) => {
                    if (scriptErr) {
                        socket.emit("output", `\r\nMySQL Error: ${scriptErr.message}`);
                    } else {
                        let finalRows = null;
                        
                        if (Array.isArray(results)) {
                            if (results.some(r => Array.isArray(r))) {
                                finalRows = results.filter(r => Array.isArray(r)).pop();
                            } else {
                                finalRows = results;
                            }
                        }

                        if (!Array.isArray(finalRows)) {
                            socket.emit("output", `\r\n[Script executed successfully.]\r\n(0 rows to display. Did you forget a SELECT or SHOW statement?)`);
                        } 
                        else if (finalRows.length === 0) {
                            socket.emit("output", `\r\n[Query executed successfully, but returned 0 rows.]`);
                        } 
                        else {
                            const columns = Object.keys(finalRows[0]).join(" | ");
                            const separator = "-".repeat(columns.length + 10);
                            let outputText = `\r\n${columns}\r\n${separator}\r\n`;
                            
                            finalRows.forEach(row => {
                                outputText += Object.values(row).join(" | ") + "\r\n";
                            });
                            
                            socket.emit("output", outputText);
                        }
                    }
                });
            }
            // ==========================================
            // NEW JUPYTER ML KERNEL (DOCKERIZED)
            // ==========================================
            else if (lang === "Jupyter") {
                if (!code || code.trim() === "") return;

                const SECRET_MARKER = "___CELL_COMPLETE___";

                // 1. If this student doesn't have a container running, start one!
                // 1. If this student doesn't have a container running, start one!
                if (!mlSessions[socket.id]) {
                    const containerName = `ml_kernel_${socket.id}`;

                    // 👇 NEW: Get the absolute path to your datasets folder on Windows
                    const datasetPath = path.resolve(path.join(__dirname, 'datasets')); 

                    // --- 🐳 SPAWN ISOLATED DOCKER CONTAINER ---
                    mlSessions[socket.id] = spawn('docker', [
                        'run', '-i', '--rm', 
                        '--name', containerName, 
                        '--net', 'none',          
                        '--memory', '1g',         
                        '--cpus', '0.5',
                        // 👇 NEW: The Secure Bridge into the container
                        '-v', `${datasetPath}:/app/datasets:ro`, 
                        'local-ml-sandbox',       
                        'python', '-i', '-u', '-q'
                    ]);

                    // --- 🚀 INJECT MATPLOTLIB OVERRIDE ON BOOT ---
                    const initScript = `
import matplotlib
matplotlib.use('Agg') 
import matplotlib.pyplot as plt
import io
import base64

def custom_show():
    buf = io.BytesIO()
    plt.savefig(buf, format='png', bbox_inches='tight')
    buf.seek(0)
    img_str = base64.b64encode(buf.read()).decode('utf-8')
    # 👇 CHANGED TO DISTINCT START AND END MARKERS 👇
    print("___PLOT_START___" + img_str + "___PLOT_END___")
    plt.clf() 

plt.show = custom_show
\n`;
                    mlSessions[socket.id].stdin.write(initScript);

                    // 2. Listen for standard output AND our secret marker
                    mlSessions[socket.id].stdout.on('data', (out) => {
                        let output = out.toString();
                        
                        if (output.includes(SECRET_MARKER)) {
                            output = output.replace(SECRET_MARKER + "\n", "").replace(SECRET_MARKER + "\r\n", "").replace(SECRET_MARKER, "");
                            
                            if (output.trim()) {
                                socket.emit("output", `\r\n${output.trim()}`);
                            }
                            socket.emit("output", `\r\n\x1b[1;32mIn [ ]:\x1b[0m `); // Green prompt
                        } else {
                            let cleanOut = output.replace(/>>> /g, "").replace(/\.\.\. /g, "");
                            if (cleanOut.trim()) socket.emit("output", `\r\n${cleanOut.trim()}`);
                        }
                    });

                    // 3. Listen for standard errors
                    mlSessions[socket.id].stderr.on('data', (err) => {
                        let errorText = err.toString().replace(/>>> /g, "").replace(/\.\.\. /g, "");
                        if (errorText.trim()) socket.emit("output", `\r\n\x1b[1;31m${errorText.trim()}\x1b[0m`);
                    });
                }

                socket.emit("output", `\r\n\x1b[1;36m[Executing Cell...]\x1b[0m`);

                // 4. Safely wrap their multi-line code in a try/except/finally block
                const sanitizedCode = code.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
                
                const pythonCommand = `
try:
    exec("""${sanitizedCode}""")
except Exception as e:
    import traceback
    traceback.print_exc()
finally:
    print('${SECRET_MARKER}')
\n`;

                // 5. Send to the persistent Python kernel
                mlSessions[socket.id].stdin.write(pythonCommand);
                return;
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
        console.log("A user disconnected:", socket.id);
        
        // Kill Standard Execution Processes
        if (processes[socket.id]) {
            processes[socket.id].kill();
            delete processes[socket.id];
        }
        
        // --- KILL PERSISTENT ML KERNELS (DOCKERIZED) ---
        if (mlSessions[socket.id]) {
            const containerName = `ml_kernel_${socket.id}`;
            
            mlSessions[socket.id].kill();
            delete mlSessions[socket.id];
            
            // Force Docker to destroy the container
            exec(`docker rm -f ${containerName}`, (err) => {
                if (err) console.error(`Failed to kill Docker container ${containerName}`);
                else console.log(`Successfully destroyed Docker Sandbox for ${socket.id}`);
            });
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

async function runSafeBoot() {
    try {
        // 1. Force the server memory to Locked
        isGlobalExamLive = false; 

        // 2. Reach into MongoDB and force everyone who is 'pending' into 'waiting'
        const result = await collection.updateMany(
            { examStatus: "pending" }, 
            { $set: { examStatus: "waiting" } }
        );
        
        console.log(`Forced ${result.modifiedCount} students into 'waiting' status.`);
    } catch (err) {
        console.error("Safe Boot Failed:", err);
    }
}
// 3. Execute the function immediately when the server turns on
runSafeBoot();
const port = 5000;
server.listen(port, () => console.log(`Server running on port ${port}`));

mongoose.connect("mongodb://localhost:27017/PBL_Final")
    .then(() => console.log("Database Connected"))
    .catch(err => console.log("Database Not Connected", err));