package app.weiban.feature.me

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.weiban.contracts.CompanionSettings
import app.weiban.contracts.Endpoints
import app.weiban.data.SessionCallOptions
import app.weiban.designsystem.tokens.WbSpace
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val STICKER_SWITCH_LABEL = "允许角色发表情包"

@Composable internal fun AiStickerSettingsPage(state: MeState) {
    var current by remember(state) { mutableStateOf<CompanionSettings?>(null) }

    fun load() =
        state.perform {
            current =
                state.repository.call(
                    Endpoints.companionEndpointsGetDefaults,
                    options = SessionCallOptions(owner = state.owner, networkOnly = true),
                )
        }

    fun save(body: JsonObject) =
        state.perform {
            current = state.call(Endpoints.companionEndpointsUpdateDefaults, body)
        }

    LaunchedEffect(state) { load() }
    val settings = current
    if (settings == null) {
        if (!state.busy && state.message != null) {
            TextButton(onClick = ::load) { Text("重试读取设置") }
        }
        return
    }
    val enabled = settings.aiStickersEnabled != false
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(STICKER_SWITCH_LABEL, Modifier.weight(1f))
        Switch(
            checked = enabled,
            onCheckedChange = { save(buildJsonObject { put("aiStickersEnabled", it) }) },
            enabled = !state.busy,
            modifier = Modifier.semantics { contentDescription = STICKER_SWITCH_LABEL },
        )
    }
    Text("适用于所有私聊和群聊。你仍可以自己发表情包。", style = MaterialTheme.typography.bodySmall)
    Text("默认发送频率", style = MaterialTheme.typography.titleSmall)
    Column(Modifier.selectableGroup()) {
        for ((frequency, label) in listOf("low" to "少发", "normal" to "适中", "high" to "多发")) {
            val selected = (settings.aiStickerFrequency ?: "low") == frequency
            val canChange = enabled && !state.busy
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .selectable(selected, enabled = canChange, role = Role.RadioButton) {
                        if (!selected) save(buildJsonObject { put("aiStickerFrequency", frequency) })
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(WbSpace.S3),
            ) {
                RadioButton(selected, onClick = null, enabled = canChange)
                Text(label, Modifier.weight(1f))
            }
        }
    }
    Text("你可以在聊天信息里单独设置。", style = MaterialTheme.typography.bodySmall)
}
