require('dotenv/config');
require('tsconfig-paths/register');
const { generateAssignment, createAssignment } = require('./src/services/assignment/assignmentGenerationService');
const { default: prisma } = require('./src/config/db/prisma');

async function testGeneration() {
    try {
        const user = await prisma.user.findFirst();
        const course = await prisma.course.findFirst({ where: { completed: true } });

        if (!user || !course) {
            console.log('User or Course not found in Dev DB');
            return;
        }

        console.log('Testing generateAssignment...');
        const generated = await generateAssignment({
            userId: user.id,
            userEmail: user.email,
            courseId: course.id,
            courseName: course.title,
            courseSubject: course.mainTopic || 'Subject',
            courseContent: course.content || 'Test content',
        });

        console.log('Testing createAssignment...');
        const assignment = await createAssignment({
            userId: user.id,
            userEmail: user.email,
            courseId: course.id,
            courseName: course.title,
            courseSubject: course.mainTopic || 'Subject',
            generated,
        });
        console.log('Success:', assignment.id);
    } catch (err) {
        console.error('FATAL ERROR:', err);
    } finally {
        process.exit(0);
    }
}

testGeneration();
