import 'server-only'
import { commentSummaries } from '@/lib/server/comment-summaries'
import { NextResponse } from 'next/server'
import { db } from '@/lib/workspace/db'
import type { CurrentUser } from '@/lib/api-auth'
import { denyUnlessSentencesVisible } from '@/lib/access'
import { isUnknownNodeCode } from '@/lib/constants'
import { logError } from '@/lib/logger'
import { activeRound, newestRound, PARTICIPATING, participation, recordView } from '@/lib/server/double-annotation'
import { participantLabelingAccess } from '@/lib/double-annotation'

export async function getRecord(user: CurrentUser, sentenceId: string) {
  try {
    const denied = await denyUnlessSentencesVisible(user, [sentenceId])
    if (denied) return denied

    const sentence = await db().sentence.findUnique({
      where: { id: sentenceId },
      include: {
        annotations: {
          include: {
            taxonomy: {
              select: { key: true }
            }
          }
        },
        assignments: {
          select: {
            membership: { select: { userId: true } }
          }
        },
        _count: {
          select: { comments: true }
        }
      }
    })

    if (!sentence) {
      return NextResponse.json({ error: 'Record not found' }, { status: 404 })
    }

    // Double annotation: whoever holds a part in a round of this record sees it
    // as their own work, for good (own answer, comments, flag and edit time;
    // no AI suggestions); managers get both answers of an active round.
    const own = (await participation(user, [sentenceId])).get(sentenceId)
    if (own) {
      const taxonomies = await db().taxonomy.findMany({ select: { id: true, key: true, isActive: true } })
      const keyOf = new Map(taxonomies.map(t => [t.id, t.key]))
      const nodes = await db().taxonomyNode.findMany({
        where: { taxonomyId: { in: own.labels.map(l => l.taxonomyId) }, code: { in: own.labels.map(l => l.nodeCode) } },
        select: { taxonomyId: true, code: true, label: true, definition: true, isLeaf: true }
      })
      const nodeOf = new Map(nodes.map(n => [`${n.taxonomyId}:${n.code}`, n]))
      const summaries = await commentSummaries([sentenceId], { authorId: user.id, sentenceIds: new Set([sentenceId]) })
      const lastEditedAt = own.labels.reduce<Date | null>(
        (latest, label) => (!latest || label.createdAt > latest ? label.createdAt : latest),
        null
      )
      return NextResponse.json({
        ...sentence,
        // The person's own part, not the record's (which would reveal the other answer).
        status: own.task.status === 'cancelled' ? 'pending' : own.task.status,
        flagged: own.task.flagged,
        recordFlagged: own.task.flagged,
        participantFlagged: false,
        lastEditedAt,
        lastEditorId: lastEditedAt ? user.id : null,
        commentSummary: summaries.get(sentenceId) ?? { total: 0, unresolved: 0 },
        assignments: sentence.assignments
          .filter(a => a.membership.userId === user.id)
          .map(a => ({ userId: a.membership.userId })),
        _count: { comments: summaries.get(sentenceId)?.total ?? 0 },
        annotations: own.labels.map(l => {
          const node = nodeOf.get(`${l.taxonomyId}:${l.nodeCode}`)
          return {
            id: `${own.task.id}:${l.taxonomyId}:${l.level}`,
            sentenceId,
            taxonomyId: l.taxonomyId,
            level: l.level,
            nodeCode: l.nodeCode,
            source: 'user' as const,
            createdAt: l.createdAt,
            labelingStartedAt: l.labelingStartedAt,
            taxonomy: { key: keyOf.get(l.taxonomyId) ?? '' },
            nodeLabel: isUnknownNodeCode(l.nodeCode) ? 'Unknown' : (node?.label ?? ''),
            nodeDefinition: node?.definition ?? null,
            isLeaf: node?.isLeaf ?? false
          }
        }),
        double: null,
        labeling: participantLabelingAccess(
          own.required.map(id => keyOf.get(id) ?? ''),
          taxonomies.filter(t => t.isActive).map(t => t.key)
        )
      })
    }
    if (user.role === 'labeller' && (await activeRound(sentenceId))) {
      return NextResponse.json({ error: 'Record not found' }, { status: 404 })
    }
    const round = user.role === 'labeller' ? null : await newestRound(sentenceId)
    const double = round ? await recordView(user, round) : null

    // Fetch labels for annotations (including handling unknown/-99)
    // Optimize: fetch all nodes in one query instead of N queries
    const annotationsToLookup = sentence.annotations.filter(ann => !isUnknownNodeCode(ann.nodeCode))

    const annotationTaxonomyIds = new Set<string>()
    const annotationCodes = new Set<string>()
    annotationsToLookup.forEach(ann => {
      annotationTaxonomyIds.add(ann.taxonomyId)
      annotationCodes.add(ann.nodeCode)
    })

    const annotationNodesPromise =
      annotationTaxonomyIds.size > 0 && annotationCodes.size > 0
        ? db().taxonomyNode.findMany({
            where: {
              taxonomyId: { in: Array.from(annotationTaxonomyIds) },
              code: { in: Array.from(annotationCodes) }
            },
            select: {
              taxonomyId: true,
              code: true,
              label: true,
              definition: true,
              isLeaf: true
            }
          })
        : Promise.resolve([])

    const aiSuggestionsPromise = db().sentenceAISuggestion.findMany({
      where: {
        sentenceId: sentenceId
      },
      include: {
        taxonomy: {
          select: { key: true }
        }
      },
      orderBy: [{ taxonomyId: 'asc' }, { level: 'asc' }]
    })

    const [annotationNodes, aiSuggestions, summaries, flaggedPart] = await Promise.all([
      annotationNodesPromise,
      aiSuggestionsPromise,
      commentSummaries([sentenceId]),
      user.role === 'labeller'
        ? null
        : db().doubleTask.findFirst({ where: { sentenceId, ...PARTICIPATING, flagged: true }, select: { id: true } })
    ])

    const nodeLookup = new Map<string, { label: string; definition: string | null; isLeaf: boolean | null }>()
    annotationNodes.forEach(node => {
      nodeLookup.set(`${node.taxonomyId}:${node.code}`, {
        label: node.label,
        definition: node.definition,
        isLeaf: node.isLeaf
      })
    })

    // Map annotations with labels
    const annotationsWithLabels = sentence.annotations.map(ann => {
      if (isUnknownNodeCode(ann.nodeCode)) {
        return {
          ...ann,
          nodeLabel: 'Unknown'
        }
      }

      const key = `${ann.taxonomyId}:${ann.nodeCode}`
      const node = nodeLookup.get(key)

      return {
        ...ann,
        nodeLabel: node?.label || '',
        nodeDefinition: node?.definition || null,
        isLeaf: node?.isLeaf || false
      }
    })

    // Fetch AI suggestions for this sentence (always fetch, will be filtered by taxonomy in frontend)
    // Combine user annotations with AI suggestions
    // For each taxonomy, show user annotations if they exist, otherwise show AI suggestions
    // Response objects only: user annotations and AI suggestions have different shapes
    const taxonomyAnnotations = new Map<string, Array<Record<string, unknown>>>()

    // Group user annotations by taxonomy
    annotationsWithLabels.forEach(ann => {
      const key = ann.taxonomy.key
      if (!taxonomyAnnotations.has(key)) {
        taxonomyAnnotations.set(key, [])
      }
      taxonomyAnnotations.get(key)!.push({
        ...ann,
        source: 'user' as const
      })
    })

    // Add AI suggestions for taxonomies that don't have user annotations
    if (aiSuggestions.length > 0) {
      // Fetch node labels for AI suggestions
      const aiTaxonomyIds = new Set(aiSuggestions.map(s => s.taxonomyId))
      const aiCodes = new Set(aiSuggestions.map(s => s.nodeCode))

      const aiNodes = await db().taxonomyNode.findMany({
        where: {
          taxonomyId: { in: Array.from(aiTaxonomyIds) },
          code: { in: Array.from(aiCodes) }
        },
        select: {
          taxonomyId: true,
          code: true,
          label: true,
          definition: true,
          isLeaf: true
        }
      })

      const aiNodeMap = new Map(aiNodes.map(n => [`${n.taxonomyId}-${n.code}`, n]))

      // Group AI suggestions by taxonomy
      const aiSuggestionsByTaxonomy = new Map<string, typeof aiSuggestions>()
      aiSuggestions.forEach(suggestion => {
        const key = suggestion.taxonomy.key
        if (!aiSuggestionsByTaxonomy.has(key)) {
          aiSuggestionsByTaxonomy.set(key, [])
        }
        aiSuggestionsByTaxonomy.get(key)!.push(suggestion)
      })

      // Add all AI suggestions for taxonomies that don't have user annotations
      aiSuggestionsByTaxonomy.forEach((suggestions, key) => {
        // Only add AI suggestions if there are no user annotations for this taxonomy
        if (!taxonomyAnnotations.has(key)) {
          taxonomyAnnotations.set(key, [])
          // Add all AI suggestions for this taxonomy
          suggestions.forEach(suggestion => {
            const node = aiNodeMap.get(`${suggestion.taxonomyId}-${suggestion.nodeCode}`)
            taxonomyAnnotations.get(key)!.push({
              id: suggestion.id,
              level: suggestion.level,
              nodeCode: suggestion.nodeCode,
              nodeLabel: node?.label || null,
              nodeDefinition: node?.definition || null,
              isLeaf: node?.isLeaf || false,
              source: 'ai' as const,
              confidenceScore: suggestion.confidenceScore,
              aiMethod: suggestion.method,
              taxonomy: {
                key: suggestion.taxonomy.key
              }
            })
          })
        }
      })
    }

    // Flatten back to array
    const finalAnnotations = Array.from(taxonomyAnnotations.values()).flat()

    // Replace annotations with enriched version
    const enrichedSentence = {
      ...sentence,
      status: sentence.status === 'escalated' ? 'pending' : sentence.status,
      flagged: sentence.flagged || Boolean(flaggedPart),
      recordFlagged: sentence.flagged,
      participantFlagged: Boolean(flaggedPart),
      commentSummary: summaries.get(sentenceId) ?? { total: 0, unresolved: 0 },
      assignments: sentence.assignments
        .filter(a => user.role !== 'labeller' || a.membership.userId === user.id)
        .map(a => ({ userId: a.membership.userId })),
      annotations: finalAnnotations,
      double,
      labeling: { editableTaxonomies: null }
    }

    return NextResponse.json(enrichedSentence)
  } catch (error) {
    await logError('Sentence detail error', error)
    return NextResponse.json({ error: 'Failed to load record' }, { status: 500 })
  }
}
