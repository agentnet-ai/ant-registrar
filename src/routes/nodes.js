const { Router } = require('express');
const { issueNode, transitionNode, getNode } = require('../services/nodeService');
const { getNodeAuditLog } = require('../services/auditService');
const authRegistrar = require('../middleware/authRegistrar');
const { sendMappedError } = require('../utils/httpErrorMap');

const router = Router();

const ownerRefFrom = (body) => ({
  ownerId: body?.ownerId ?? body?.owner_id,
  ownerSlug: body?.ownerSlug ?? body?.owner_slug,
});

// Issue a node. Authenticated; the owner comes from the registrar key.
router.post('/', authRegistrar, async (req, res) => {
  try {
    const body = req.body || {};
    const issued = await issueNode(req.registrarAuth, {
      ownerRef: ownerRefFrom(body),
      requestedNodeId: body.nodeId ?? body.node_id ?? body.id,
    });
    res.status(201).json(issued);
  } catch (err) {
    sendMappedError(res, err);
  }
});

// Governed lifecycle transition. Authenticated and owner-scoped.
router.post('/:id/state', authRegistrar, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await transitionNode(req.registrarAuth, req.params.id, {
      state: body.state,
      reasonCode: body.reasonCode ?? body.reason_code,
      reason: body.reason,
      ownerRef: ownerRefFrom(body),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    sendMappedError(res, err);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const node = await getNode(req.params.id);
    res.json(node);
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return res.status(404).json({ error: 'Node not found' });
    }
    res.status(500).json({ error: 'Failed to fetch node' });
  }
});

router.get('/:id/audit', async (req, res) => {
  try {
    await getNode(req.params.id);
    const parsed = parseInt(req.query.limit || '50', 10);
    const limit = Math.min(Math.max(Number.isNaN(parsed) ? 50 : parsed, 1), 200);
    const events = await getNodeAuditLog(req.params.id, limit);
    res.json({ nodeId: req.params.id, events });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return res.status(404).json({ error: 'Node not found' });
    }
    console.error('GET /nodes/:id/audit error:', err.message, err.stack);
    res.status(500).json({ error: 'Failed to fetch audit log' });
  }
});

module.exports = router;
