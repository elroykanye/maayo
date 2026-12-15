package dev.maayo.spring.api

import com.fasterxml.jackson.core.JsonProcessingException
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.time.Instant
import java.time.format.DateTimeParseException

internal object MutationValidation {
    val mapper = ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
    private val requiredText = listOf("channel", "entityType", "entityId", "authorIdentityId", "deviceId")
    private val operations = setOf("CREATE", "UPDATE", "DELETE", "PATCH")
    private val isoTimestamp = Regex(
        """\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-7]):[0-5]\d|[+-]18:00)""",
    )

    fun readBatch(body: JsonNode): List<JsonNode>? {
        val rows = body.get("mutations") ?: return null
        if (!rows.isArray || rows.any { !it.isObject || it.get("id")?.isTextual != true }) return null
        return rows.toList()
    }

    fun rejection(row: JsonNode): RejectedMutation? {
        val id = row.get("id").textValue()
        fun invalid(reason: String, code: String = "invalid_mutation") = RejectedMutation(id, reason, code)

        if (id.isBlank()) return invalid("id is required")
        if (id.length > 26) return invalid("id must be at most 26 characters")
        for (field in requiredText) {
            val value = row.get(field)?.textValue()
            if (value.isNullOrBlank()) return invalid("$field is required")
            if (value.length > 255) return invalid("$field must be at most 255 characters")
        }
        val op = row.get("op")?.textValue()
        if (op !in operations) return invalid("op is not supported")
        if (!validTimestamp(row.get("clientTs")?.textValue())) {
            return invalid("clientTs must be an ISO-8601 timestamp with an offset")
        }
        val parents = row.get("parentIds")
        if (parents != null && (!parents.isArray || parents.any { it.textValue().isNullOrBlank() })) {
            return invalid("parentIds must contain non-blank strings")
        }
        val payload = if (op == "DELETE" && !row.has("payload")) "{}" else row.get("payload")?.textValue()
        if (payload == null || !validPayload(payload, op == "DELETE")) {
            return invalid("payload must encode a JSON object or be empty for DELETE", "invalid_payload")
        }
        return null
    }

    fun toMutation(row: JsonNode): Mutation = Mutation(
        id = row.get("id").textValue(),
        channel = row.get("channel").textValue(),
        entityType = row.get("entityType").textValue(),
        entityId = row.get("entityId").textValue(),
        op = row.get("op").textValue(),
        payload = row.get("payload")?.textValue() ?: "{}",
        authorIdentityId = row.get("authorIdentityId").textValue(),
        deviceId = row.get("deviceId").textValue(),
        clientTs = row.get("clientTs").textValue(),
        parentIds = row.get("parentIds")?.map { it.textValue() }.orEmpty(),
    )

    private fun validTimestamp(value: String?): Boolean {
        if (value == null || !isoTimestamp.matches(value)) return false
        return try {
            Instant.parse(value)
            true
        } catch (_: DateTimeParseException) {
            false
        }
    }

    private fun validPayload(payload: String, isDelete: Boolean): Boolean {
        if (isDelete && payload.isBlank()) return true
        return try {
            val value = mapper.readTree(payload)
            value != null && (value.isObject || (isDelete && value.isNull))
        } catch (_: JsonProcessingException) {
            false
        }
    }
}
