import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function main() {
    const course = await prisma.course.findUnique({
        where: { id: '69a247c8a42dc15547afc89a' },
        select: { id: true, title: true, mainTopic: true, metadata: true, content: true }
    });

    console.log(JSON.stringify(course, null, 2));
}

main()
    .catch(e => {
        console.error(e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
