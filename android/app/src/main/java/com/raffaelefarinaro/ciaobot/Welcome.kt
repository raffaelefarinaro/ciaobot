package com.raffaelefarinaro.ciaobot

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun Welcome(scan: () -> Unit, enter: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val action = Modifier.fillMaxWidth().heightIn(min = 54.dp)
    val shape = RoundedCornerShape(16.dp)
    Surface(Modifier.fillMaxSize(), color = colors.background) {
        BoxWithConstraints(contentAlignment = Alignment.Center) {
            val height = maxHeight
            Column(Modifier.widthIn(max = 520.dp).fillMaxWidth().verticalScroll(rememberScrollState())
                .heightIn(min = height).padding(horizontal = 24.dp).padding(bottom = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally) {
                Spacer(Modifier.height(24.dp))
                Spacer(Modifier.weight(1f))
                Image(painterResource(R.drawable.mark), "Ciaobot", Modifier.size(104.dp).drawBehind {
                    val radius = size.width * 1.7f
                    drawCircle(Brush.radialGradient(listOf(colors.primary.copy(alpha = .14f), Color.Transparent),
                        center, radius), radius)
                }.clip(RoundedCornerShape(24.dp)))
                Spacer(Modifier.height(28.dp))
                Text("ciao.", Modifier.semantics { heading() }, fontSize = 48.sp, lineHeight = 54.sp,
                    letterSpacing = (-1.8).sp, fontWeight = FontWeight.Black, color = colors.onSurface)
                Spacer(Modifier.height(10.dp))
                Text(tr("Your Ciaobot, in your pocket."), fontSize = 20.sp, lineHeight = 26.sp,
                    textAlign = TextAlign.Center, color = colors.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                Spacer(Modifier.height(24.dp))
                Button(scan, action, shape = shape) {
                    Icon(painterResource(R.drawable.scan), null)
                    Spacer(Modifier.width(10.dp))
                    Text(tr("Scan QR Code"), fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.height(12.dp))
                Button(enter, action, shape = shape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.onSurface.copy(alpha = .08f),
                        contentColor = colors.onSurface)) {
                    Icon(painterResource(R.drawable.keyboard), null)
                    Spacer(Modifier.width(10.dp))
                    Text(tr("Enter Address"), fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                }
                Text(emphasized(tr("The QR is in **Settings → Devices** on the computer running Ciaobot.")), Modifier.padding(horizontal = 12.dp).padding(top = 18.dp), textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                TextButton({
                    val url = Uri.parse("https://www.raffaelefarinaro.com/ciaobot/")
                    try { context.startActivity(Intent(Intent.ACTION_VIEW, url)) }
                    catch (_: ActivityNotFoundException) {
                        Toast.makeText(context, tr("Install a browser to open the setup guide."), Toast.LENGTH_LONG).show()
                    }
                }) {
                    Text(emphasized(tr("No Ciaobot yet? **Set it up on your Mac or a server**")), textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

/** `**bold**` marks, as in the shared translations. */
private fun emphasized(text: String) = buildAnnotatedString {
    text.split("**").forEachIndexed { index, part ->
        if (index % 2 == 0) append(part) else withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(part) }
    }
}
