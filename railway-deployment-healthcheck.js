// Railway Deployment Health Check
// This script performs comprehensive checks for common deployment issues
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");
const { MongoClient, ServerApiVersion } = require("mongodb");
const nodemailer = require("nodemailer");

// Load environment variables
dotenv.config();

console.log("🔍 Railway Deployment Health Check");
console.log("================================");

// Check Environment Variables
console.log("\n📊 Environment Variables Check:");
const requiredEnvVars = [
  "DATABASE_URL",
  "NODE_ENV",
  "ALLOWED_ORIGINS",
  "CLIENT_URL",
  "SERVER_URL",
  "SERVER_API_URL", 
  "JWT_SECRET",
  "OPENAI_API_KEY",
  "EMAIL_SMTP_PASSWORD"
];

const missingVars = [];
requiredEnvVars.forEach(varName => {
  if (!process.env[varName]) {
    missingVars.push(varName);
    console.log(`❌ Missing: ${varName}`);
  } else {
    console.log(`✅ Found: ${varName}`);
  }
});

// Parse and check ALLOWED_ORIGINS
console.log("\n🔒 CORS Configuration Check:");
let allowedOrigins;
try {
  if (typeof process.env.ALLOWED_ORIGINS === "string") {
    try {
      allowedOrigins = JSON.parse(process.env.ALLOWED_ORIGINS);
    } catch {
      allowedOrigins = process.env.ALLOWED_ORIGINS.split(",").map(url => url.trim());
    }
    console.log(`✅ ALLOWED_ORIGINS parsed successfully: ${allowedOrigins.join(", ")}`);
  } else {
    console.log("❌ ALLOWED_ORIGINS is not properly defined");
    missingVars.push("ALLOWED_ORIGINS");
  }
} catch (error) {
  console.log(`❌ Error parsing ALLOWED_ORIGINS: ${error.message}`);
  missingVars.push("ALLOWED_ORIGINS");
}

// Check Static Files
console.log("\n📁 Static Files Check:");
const staticPaths = [
  path.join(__dirname, "public"),
  path.join(__dirname, "public/static"),
  path.join(__dirname, "public/static/index.html"),
  path.join(__dirname, "public/static/style.css"),
  path.join(__dirname, "public/static/favicon.ico"),
  path.join(__dirname, "public/static/public/Learnrithm.png")
];

staticPaths.forEach(filePath => {
  try {
    if (fs.existsSync(filePath)) {
      console.log(`✅ Found: ${filePath}`);
    } else {
      console.log(`❌ Missing: ${filePath}`);
    }
  } catch(err) {
    console.log(`❌ Error checking path ${filePath}: ${err.message}`);
  }
});

// Test MongoDB Connection with Timeout
console.log("\n🗄️ MongoDB Connection Test:");
async function testDatabaseConnection() {
  const uri = process.env.DATABASE_URL;
  if (!uri) {
    console.log("❌ DATABASE_URL environment variable is missing");
    return;
  }

  const client = new MongoClient(uri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
    connectTimeoutMS: 5000, // 5 second timeout
    serverSelectionTimeoutMS: 5000 // 5 second timeout
  });

  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    console.log("✅ Successfully connected to MongoDB and verified connection");
    await client.close();
  } catch (error) {
    console.log(`❌ MongoDB connection error: ${error.message}`);
  }
}

// Test Email Configuration
console.log("\n📧 Email Configuration Test:");
async function testEmailConfiguration() {
  const host = process.env.EMAIL_SMTP_HOST || "smtp.zeptomail.com";   
  const port = parseInt(process.env.EMAIL_SMTP_PORT || "587");
  const user = process.env.EMAIL_SMTP_USERNAME || "emailapikey";      
  const pass = process.env.EMAIL_SMTP_PASSWORD;
  
  console.log(`Host: ${host}`);
  console.log(`Port: ${port}`);
  console.log(`User: ${user}`);
  console.log(`Password: ${pass ? "Configured" : "MISSING"}`);

  if (!pass) {
    console.log("❌ EMAIL_SMTP_PASSWORD is missing");
    return;
  }
  
  try {
    const transporter = nodemailer.createTransport({
      host: host,
      port: port,
      secure: port === 465,
      auth: {
        user: user,
        pass: pass
      }
    });
    
    // Verify transporter connection (doesn't send email)
    const verification = await transporter.verify();
    if (verification) {
      console.log("✅ Email configuration verified successfully");
    }
  } catch (error) {
    console.log(`❌ Email configuration error: ${error.message}`);
  }
}

// Run all checks
(async () => {
  try {
    await testDatabaseConnection();
    await testEmailConfiguration();
    
    // Summary
    console.log("\n📋 Health Check Summary:");
    if (missingVars.length > 0) {
      console.log(`❌ Missing environment variables: ${missingVars.join(", ")}`);
      console.log("⚠️ Fix the missing environment variables in Railway and redeploy");
    } else {
      console.log("✅ All required environment variables are present");
    }
    
    console.log("\n✨ Health check complete. If issues were found, fix them in your Railway configuration.");
  } catch (error) {
    console.error("Error during health check:", error);
  }
})();
