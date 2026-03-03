
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
    const userId = "68b2ee6025b4cfea881ec1a3";
    const courseId = "69644156a549d483ed5cf016";

    console.log("Checking Course...");
    const course = await prisma.course.findUnique({
        where: { id: courseId }
    });
    console.log("Course State:", JSON.stringify(course, null, 2));

    console.log("\nChecking Assignments...");
    const assignments = await prisma.assignment.findMany({
        where: {
            userId,
            courseId
        }
    });
    console.log("Assignments Found:", JSON.stringify(assignments, null, 2));

    console.log("\nChecking Certificates...");
    const certificates = await prisma.certificate.findMany({
        where: {
            userId,
            courseId
        }
    });
    console.log("Certificates Found:", JSON.stringify(certificates, null, 2));
}

main().catch(console.error).finally(() => prisma.$disconnect());
