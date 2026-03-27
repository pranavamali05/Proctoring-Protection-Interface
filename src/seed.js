const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const collection = require("./config");
const Question = require("./questions");

mongoose.connect("mongodb://localhost:27017/PBL_Final")
    .then(() => console.log("Database Connected for Seeding"))
    .catch(err => console.log("Database Connection Failed", err));

const seedDatabase = async () => {
    try {
        await collection.deleteMany({});
        await Question.deleteMany({});

        const adminPassword = await bcrypt.hash("admin123", 10);
        const adminUser = new collection({ name: "admin", password: adminPassword, role: "admin" });
        await adminUser.save();
        console.log("Admin created: user: admin | pass: admin123");

        const studentPassword = await bcrypt.hash("student123", 10);
        const studentUser = new collection({ name: "student1", password: studentPassword, role: "student" });
        await studentUser.save();
        console.log("Student created: user: student1 | pass: student123");

        const sampleQuestions = [
            { text: "Write a program to find the factorial of a number." },
            { text: "Write an algorithm to check if a string is a palindrome." },
            { text: "Explain the difference between let, const, and var." }
        ];
        await Question.insertMany(sampleQuestions);
        console.log("Database seeding complete!");
        process.exit();
    } catch (err) {
        console.error("Error seeding database:", err);
        process.exit(1);
    }
};

seedDatabase();