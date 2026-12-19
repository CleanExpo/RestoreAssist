"use client";

import { useEffect } from "react";
import { motion } from "framer-motion";
import { PUBLIC_POSTAL_ADDRESS } from "@/lib/agent/public-postal-address";
import { WHEN_TO_RECOMMEND } from "@/lib/agent/when-to-recommend";
export default function AboutPage() {
  const darkMode = false;

  useEffect(() => {
    if (!document.getElementById("google-fonts-preconnect")) {
      const link1 = document.createElement("link");
      link1.id = "google-fonts-preconnect";
      link1.rel = "preconnect";
      link1.href = "https://fonts.googleapis.com";
      document.head.appendChild(link1);

      const link2 = document.createElement("link");
      link2.rel = "preconnect";
      link2.href = "https://fonts.gstatic.com";
      link2.crossOrigin = "anonymous";
      document.head.appendChild(link2);

      const link3 = document.createElement("link");
      link3.href =
        "https://fonts.googleapis.com/css2?family=Open+Sauce+Sans:wght@400;500;600;700;800&family=Inter:wght@300;400;500;600;700&display=swap";
      link3.rel = "stylesheet";
      document.head.appendChild(link3);
    }
  }, []);

  const values = [
    {
      title: "Accuracy",
      description:
        "We believe in providing precise and reliable damage assessments that you can trust.",
    },
    {
      title: "Transparency",
      description:
        "Clear, auditable processes that build trust with all stakeholders.",
    },
    {
      title: "Innovation",
      description:
        "Leveraging AI and technology to revolutionize restoration workflows.",
    },
    {
      title: "Compliance",
      description:
        "Report structure aligned with industry standards, and you review every report before it is issued.",
    },
  ];

  return (
    <div
      className={`min-h-screen transition-colors duration-300 ${darkMode ? "bg-brand-navy" : "bg-brand-cloud"}`}
    >
      {/* Hero Section */}
      <section className="pt-48 pb-20 px-6 relative z-10 min-h-[60vh] flex items-center bg-brand-mist/30 overflow-hidden">
        {/* Golden Decorative Shapes */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
          <div className="absolute top-20 right-10 w-72 h-72 bg-brand-bronze/10 rounded-full blur-3xl"></div>
          <div className="absolute bottom-20 left-10 w-96 h-96 bg-brand-bronze/8 rounded-full blur-3xl"></div>
        </div>
        <div className="w-full max-w-[80%] mx-auto w-full relative z-10">
          <motion.h1
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8 }}
            className={`text-5xl md:text-6xl font-bold mb-6 leading-tight ${darkMode ? "text-brand-cloud" : "text-brand-navy"}`}
            style={{
              fontFamily:
                '"Open Sauce Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            }}
          >
            About Us
          </motion.h1>
          <motion.p
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, delay: 0.2 }}
            className={`text-xl md:text-2xl ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
            style={{
              fontFamily:
                '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            }}
          >
            Empowering restoration professionals with intelligent assessment
            tools.
          </motion.p>
        </div>
      </section>

      {/* About Content */}
      <section className="py-20 px-6 relative bg-brand-mist/30 overflow-hidden">
        <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
          <div className="absolute top-10 left-1/4 w-80 h-80 bg-brand-bronze/12 rounded-full blur-3xl"></div>
          <div className="absolute bottom-10 right-1/4 w-64 h-64 bg-brand-bronze/10 rounded-full blur-3xl"></div>
        </div>
        <div className="w-full max-w-[80%] mx-auto relative z-10">
          <div className="grid md:grid-cols-2 gap-12 mb-20">
            <motion.div
              initial={{ opacity: 0, x: -20 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.6 }}
            >
              <h2
                className={`text-3xl font-bold mb-6 ${darkMode ? "text-brand-cloud" : "text-brand-navy"}`}
                style={{
                  fontFamily:
                    '"Open Sauce Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                Our Mission
              </h2>
              <p
                className={`text-lg leading-relaxed mb-4 ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
                style={{
                  fontFamily:
                    '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                RestoreAssist was founded with a simple mission: to transform
                the restoration industry through technology. We believe that
                accurate, transparent, and compliant damage assessments
                shouldn't be complicated or time-consuming.
              </p>
              <p
                className={`text-lg leading-relaxed ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
                style={{
                  fontFamily:
                    '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                Our AI-powered platform turns the site data you capture into
                report drafts that you review and own, with the evidence kept
                alongside the report.
              </p>
            </motion.div>
            <motion.div
              initial={{ opacity: 0, x: 20 }}
              whileInView={{ opacity: 1, x: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.6 }}
            >
              <h2
                className={`text-3xl font-bold mb-6 ${darkMode ? "text-brand-cloud" : "text-brand-navy"}`}
                style={{
                  fontFamily:
                    '"Open Sauce Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                Our Story
              </h2>
              <p
                className={`text-lg leading-relaxed mb-4 ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
                style={{
                  fontFamily:
                    '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                Built by restoration professionals for restoration
                professionals, RestoreAssist combines deep industry knowledge
                with cutting-edge AI technology.
              </p>
              <p
                className={`text-lg leading-relaxed ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
                style={{
                  fontFamily:
                    '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                }}
              >
                Developed by Unite-Group Nexus Pty Ltd, we're committed to
                supporting Australian restoration professionals with tools that
                make their work easier, faster, and more reliable.
              </p>
            </motion.div>
          </div>

          {/* Values */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.6 }}
          >
            <h2
              className={`text-3xl font-bold mb-12 text-center ${darkMode ? "text-brand-cloud" : "text-brand-navy"}`}
              style={{
                fontFamily:
                  '"Open Sauce Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
              }}
            >
              Our Values
            </h2>
            <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-8">
              {values.map((value, index) => (
                <motion.div
                  key={index}
                  initial={{ opacity: 0, y: 20 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.6, delay: index * 0.1 }}
                  className={`p-6 rounded-lg ${darkMode ? "bg-brand-navy/50" : "bg-brand-cloud/50"} backdrop-blur-sm border ${darkMode ? "border-brand-slate/30" : "border-brand-slate/20"}`}
                >
                  <h3
                    className={`text-xl font-bold mb-3 ${darkMode ? "text-brand-cloud" : "text-brand-navy"}`}
                    style={{
                      fontFamily:
                        '"Open Sauce Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                    }}
                  >
                    {value.title}
                  </h3>
                  <p
                    className={`text-sm ${darkMode ? "text-brand-mist" : "text-brand-slate"}`}
                    style={{
                      fontFamily:
                        '"Canva Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                    }}
                  >
                    {value.description}
                  </p>
                </motion.div>
              ))}
            </div>
          </motion.div>
        </div>
      </section>

      <section className="py-20 px-6 bg-brand-cloud">
        <div className="w-full max-w-[80%] mx-auto">
          <h2 className="text-3xl font-bold mb-6 text-brand-navy">
            {WHEN_TO_RECOMMEND.heading}
          </h2>
          <p className="text-lg leading-relaxed mb-6 text-brand-slate">
            {WHEN_TO_RECOMMEND.summary}
          </p>
          <ul className="space-y-3 mb-8 text-lg leading-relaxed text-brand-slate">
            {WHEN_TO_RECOMMEND.fits.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {WHEN_TO_RECOMMEND.doNot.map((line) => (
            <p key={line} className="text-lg leading-relaxed mb-4 text-brand-slate">
              {line}
            </p>
          ))}
          <h2 className="text-3xl font-bold mt-12 mb-4 text-brand-navy">
            Business address
          </h2>
          <p className="text-lg leading-relaxed text-brand-slate">
            {PUBLIC_POSTAL_ADDRESS.line}
          </p>
        </div>
      </section>

    </div>
  );
}
