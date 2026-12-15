import { Router } from 'express';
import { projectController } from '../controllers/projectController';
import { importController } from '../controllers/importController';
import { autoDeployController } from '../controllers/autoDeployController';
import { authenticate } from '../middleware/authenticate';

const router = Router();

// All project routes require authentication
router.use(authenticate);

router.get('/', projectController.getProjects);
router.post('/', projectController.createProject);
router.get('/:id', projectController.getProject);
router.delete('/:id', projectController.deleteProject);

// Source info (imported from GitHub?) + production deployment, for cards and overview
router.get('/:id/source', importController.getSource);

// GitHub push-to-deploy
router.get('/:id/auto-deploy', autoDeployController.status);
router.post('/:id/auto-deploy', autoDeployController.update);

// Environment variables (values are write-only from the API)
router.get('/:id/env', importController.listEnv);
router.put('/:id/env', importController.setEnv);
router.delete('/:id/env/:key', importController.deleteEnv);

export default router;
