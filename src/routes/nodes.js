const { Router } = require('express');
const { issueNode, transitionNode, getNode, getNodeIdentity } = require('../services/nodeService');
const { getNodeAuditLog, publicAuditView } = require('../services/auditService');
const authRegistrar = require('../middleware/authRegistrar');
const { sendMappedError } = require('../utils/httpErrorMap');

const router = Router();

const ownerRefFrom = (body) => ({
  ownerId: body?.ownerId ?? body?.owner_id,
  ownerSlug: body?.ownerSlug ?? body?.owner_slug,
  ownerPrincipalId: body?.ownerPrincipalId ?? body?.owner_principal_id,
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

// Audit read (ANS §8.7 accessible for review, §8.9 no concealment).
// Lifecycle facts are public: event type, time, prior/new state, reason code.
// The acting key id, the free-text reason and the raw payload are returned
// only to a key of the node's own owner (see docs/REGISTRAR_FOUNDATION.md).
router.get('/:id/audit', authRegistrar.optional, async (req, res) => {
  try {
    const node = await getNodeIdentity(req.params.id);
    const parsed = parseInt(req.query.limit || '50', 10);
    const limit = Math.min(Math.max(Number.isNaN(parsed) ? 50 : parsed, 1), 200);
    const events = await getNodeAuditLog(req.params.id, limit);
    const isOwner = Boolean(req.registrarAuth) && Number(req.registrarAuth.ownerId) === Number(node.ownerId);
    res.json({
      nodeId: req.params.id,
      visibility: isOwner ? 'owner' : 'public',
      events: isOwner ? events : events.map(publicAuditView),
    });
  } catch (err) {
    if (err.code === 'NODE_NOT_FOUND') {
      return res.status(404).json({ error: 'Node not found' });
    }
    sendMappedError(res, err);
  }
});

module.exports = router;
