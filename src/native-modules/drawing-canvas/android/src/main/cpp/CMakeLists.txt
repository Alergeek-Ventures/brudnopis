# libink for the app side (Android NDK). Add to the drawing-canvas module:
#   android { externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt") } } }
cmake_minimum_required(VERSION 3.22)
project(ink C)
add_library(ink_jni SHARED ink.c ink_jni.c)
target_compile_options(ink_jni PRIVATE -O2 -std=c99 -Wall)
target_link_libraries(ink_jni log jnigraphics)
